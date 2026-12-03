"""RiftNet: entity-set transformer with a value head and a pointer policy head.

Input (one decision, see dataset.collate / wire.py):
  global   (B, G)         game-level features (points, phase, pending decision, battlefields, ...)
  entities (B, nE, F)     one row per object the player can see (+ unseen-card count rows), dynamic features
  card_idx (B, nE)        card embedding row (0 pad, 1 unknown) — static card features are looked up from it too
  actions  (B, nA, A)     one row per option of the decision
  ptr_*    (B, nA, P)     pointers from each option to entity rows (-1 = hidden/unknown), with a role and a value
Output:
  value  (B,)      expected outcome for the player to act, in [-1, 1]
  logits (B, nA)   one score per option (padding = -inf)

Architecture: entity tokens = proj(dynamic) + proj(card embedding) + proj(static card features); a global token;
a pre-norm transformer encoder over [global, entities]; value = MLP(global token); each option = proj(option features)
+ mean over its pointers of (entity output | learned "unknown") + role embedding + value projection, combined with the
global token in an MLP that outputs the logit.

epyc-3 options (docs/ai/epyc-3-spec.md §3.3, §5.1, §5.3), all off by default so old configs and checkpoints are
today's model exactly:
  base_dims  {G, F, A, S}: the input widths of the base (surgered-from) net. The base input layers read only the first
             columns of each layout; the extra columns go through zero-initialised, bias-free side projections
             (`glob_x`, `ent_x`, `act_x`, `static_x`) that add exactly 0.0 until they learn. A layout without extra
             columns gets no side layer.
  aux        number of auxiliary value outputs on the global token (0 = no head; epyc-3: 6, see AUX_NAMES). Computed
             only by forward(..., return_aux=True); servers and ONNX never compute it.
  hid        hidden-card outputs per entity token (0 = no head; epyc-3: 2). A TRAINING TARGET only (Jonathon's ruling
             2026-12-01): on each opponent unseen row, logit k (0 hand, 1 facedown) = log-odds that one unseen copy of
             that card is in the opponent's hand / facedown, graded against the true cards (shard trailer v2), which are
             never an input. Computed only by forward(..., return_hid=True): the trainer, and the inference server on
             a request with OBS_FLAG_HID (search.hidDeal, off by default: a weighted deal of the opponent's hidden cards
             predicted from the deciding player's observation; Jonathon's sign-off 2026-12-02). ONNX never computes it.
  card_id_dropout (constructor argument / attribute, not in model_cfg): in training mode only, each entity's
             `card_emb` index becomes 1 ("unknown") with this probability; the static card features keep the true row.
"""
from __future__ import annotations

import math

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as Fn

SIZES = {
    "tiny":   dict(d_model=64,  layers=2, heads=4, ff=128),
    "small":  dict(d_model=128, layers=4, heads=4, ff=384),
    "medium": dict(d_model=256, layers=6, heads=8, ff=768),
    "large":  dict(d_model=384, layers=8, heads=8, ff=1536),
}

# spare embedding rows so new cards added to cards.json later don't change the model's shape
CARD_ROW_HEADROOM = 512

# auxiliary value outputs (spec §5.1), in this order; fdiff is tanh, turnsLeft sigmoid, the point counts are linear
AUX_NAMES = ("fdiff", "pts2_me", "pts2_opp", "pts4_me", "pts4_opp", "turnsLeft")
# layout key in base_dims -> model_cfg key of its full width
BASE_KEYS = (("G", "G"), ("F", "F"), ("A", "A"), ("S", "static_dim"))
SIDE_LAYERS = ("glob_x", "ent_x", "act_x", "static_x")


def model_config(schema, size: str = "small", base_dims: dict | None = None, aux: int = 0, hid: int = 0, **over) -> dict:
    if size not in SIZES:
        raise ValueError(f"unknown model size {size}; one of {list(SIZES)}")
    c = dict(SIZES[size])
    c.update({k: v for k, v in over.items() if v is not None})
    c.update(size=size, G=schema.G, F=schema.F, A=schema.A, P=schema.P, n_roles=schema.n_roles,
             static_dim=schema.static_dim, card_rows=schema.card_rows + CARD_ROW_HEADROOM, schema_hash=schema.schema_hash)
    bd = normalise_base_dims(c, base_dims)
    if bd:
        c["base_dims"] = bd
    if aux:
        c["aux"] = int(aux)
    if hid:
        c["hid"] = int(hid)
    return c


def normalise_base_dims(cfg: dict, base_dims: dict | None) -> dict | None:
    """Validated base_dims for a model config, or None when there are no extra columns (then no side layers exist and
    the model is the plain one). Each base width must be in [1, full width]."""
    if not base_dims:
        return None
    out = {}
    for k, full_key in BASE_KEYS:
        b = int(base_dims.get(k, cfg[full_key]))
        if not 0 < b <= int(cfg[full_key]):
            raise ValueError(f"base_dims[{k}] = {b} must be in 1..{cfg[full_key]}")
        out[k] = b
    if all(out[k] == int(cfg[fk]) for k, fk in BASE_KEYS):
        return None
    return out


class RiftNet(nn.Module):
    def __init__(self, cfg: dict, card_static: np.ndarray | None = None, dropout: float = 0.0, card_id_dropout: float = 0.0):
        super().__init__()
        self.cfg = dict(cfg)
        self.card_id_dropout = float(card_id_dropout)
        d, rows = cfg["d_model"], cfg["card_rows"]
        # epyc-3 surgery: the base input layers keep the base widths (so the base slices run today's kernels with
        # today's reduction length, bit-exact); the extra columns go through the side layers created further down
        bd = normalise_base_dims(cfg, cfg.get("base_dims"))
        self.base = bd   # None: the plain model
        in_G, in_F, in_A, in_S = (bd["G"], bd["F"], bd["A"], bd["S"]) if bd else (cfg["G"], cfg["F"], cfg["A"], cfg["static_dim"])
        self.base_G, self.base_F, self.base_A, self.base_S = in_G, in_F, in_A, in_S
        self.card_emb = nn.Embedding(rows, d)
        nn.init.normal_(self.card_emb.weight, std=0.02)
        static = torch.zeros(rows, cfg["static_dim"])
        if card_static is not None:
            self.set_card_static(card_static, static)
        self.register_buffer("card_static", static, persistent=False)
        self.static_proj = nn.Linear(in_S, d)
        self.ent_proj = nn.Linear(in_F, d)
        self.glob_proj = nn.Sequential(nn.Linear(in_G, d), nn.GELU(), nn.Linear(d, d))
        layer = nn.TransformerEncoderLayer(d, cfg["heads"], cfg["ff"], dropout, batch_first=True, norm_first=True, activation="gelu")
        self.encoder = nn.TransformerEncoder(layer, cfg["layers"], enable_nested_tensor=False)
        self.norm = nn.LayerNorm(d)
        self.value_head = nn.Sequential(nn.Linear(d, d), nn.GELU(), nn.Linear(d, 1))
        self.act_proj = nn.Linear(in_A, d)
        self.role_emb = nn.Embedding(cfg["n_roles"], d)
        self.ptr_val = nn.Linear(1, d)
        self.unknown = nn.Parameter(torch.zeros(d))
        self.policy_head = nn.Sequential(nn.LayerNorm(d), nn.Linear(d, d), nn.GELU(), nn.Linear(d, 1))
        # epyc-3 modules, created after all of the above so the base modules' initialisation (RNG draws) is unchanged.
        # None when absent (plain attributes, not in the state dict).
        self.glob_x = self.ent_x = self.act_x = self.static_x = None
        if bd is not None:
            self.glob_x = self._side(cfg["G"] - in_G, d)
            self.ent_x = self._side(cfg["F"] - in_F, d)
            self.act_x = self._side(cfg["A"] - in_A, d)
            self.static_x = self._side(cfg["static_dim"] - in_S, d)
        n_aux = int(cfg.get("aux", 0) or 0)
        self.aux_head = None
        if n_aux:
            head = nn.Sequential(nn.Linear(d, d), nn.GELU(), nn.Linear(d, n_aux))
            nn.init.zeros_(head[2].weight)
            nn.init.zeros_(head[2].bias)
            self.aux_head = head
        # hidden-card head: created after every other module (aux_head included), so their initialisation is unchanged
        n_hid = int(cfg.get("hid", 0) or 0)
        self.hid_head = None
        if n_hid:
            head = nn.Sequential(nn.Linear(d, d), nn.GELU(), nn.Linear(d, n_hid))
            nn.init.zeros_(head[2].weight)
            nn.init.zeros_(head[2].bias)
            self.hid_head = head

    @staticmethod
    def _side(n_in: int, d: int) -> nn.Linear | None:
        if n_in <= 0:
            return None
        lin = nn.Linear(n_in, d, bias=False)
        nn.init.zeros_(lin.weight)
        return lin

    def side_layers(self) -> dict[str, nn.Linear]:
        """The side projections that exist (name -> layer)."""
        return {n: m for n in SIDE_LAYERS if (m := getattr(self, n)) is not None}

    @staticmethod
    def set_card_static(table: np.ndarray, out: torch.Tensor | None = None) -> torch.Tensor:
        t = torch.as_tensor(np.asarray(table, np.float32))
        if out is None:
            return t
        if t.shape[0] > out.shape[0]:
            raise ValueError(f"card table has {t.shape[0]} rows but the model only {out.shape[0]}: train a new model")
        out[: t.shape[0]] = t
        return out

    def load_card_static(self, table: np.ndarray) -> None:
        self.set_card_static(table, self.card_static.data)

    def forward(self, global_, entities, card_idx, entity_mask, actions, action_mask, ptr_idx, ptr_role, ptr_val,
                return_aux: bool = False, return_hid: bool = False):
        """(value, logits), then aux (B, aux) if return_aux, then hid (B, nE, hid) logits if return_hid (None without
        the head)."""
        B, nE, _ = entities.shape
        nA = actions.shape[1]
        rows = self.card_emb.num_embeddings
        cidx = torch.where(card_idx < rows, card_idx, torch.ones_like(card_idx))
        eidx = cidx
        if self.training and self.card_id_dropout > 0:   # identity dropout: the embedding row only, not the static row
            drop = torch.rand(cidx.shape, device=cidx.device) < self.card_id_dropout
            eidx = torch.where(drop & (cidx > 0), torch.ones_like(cidx), cidx)   # padding rows (0) stay padding
        if self.base is None:
            ent = self.ent_proj(entities) + self.card_emb(eidx) + self.static_proj(self.card_static[cidx])
            g = self.glob_proj(global_).unsqueeze(1)
        else:
            # y + 0.0 == y: with zero side weights every sum below equals the base net's, bit for bit
            F0, S0, G0 = self.base_F, self.base_S, self.base_G
            ent = self.ent_proj(entities[..., :F0].contiguous())
            if self.ent_x is not None:
                ent = ent + self.ent_x(entities[..., F0:].contiguous())
            ent = ent + self.card_emb(eidx) + self.static_proj(self.card_static[:, :S0][cidx])
            if self.static_x is not None:
                ent = ent + self.static_x(self.card_static[:, S0:][cidx])
            g0 = self.glob_proj[0](global_[:, :G0].contiguous())
            if self.glob_x is not None:
                g0 = g0 + self.glob_x(global_[:, G0:].contiguous())
            g = self.glob_proj[2](self.glob_proj[1](g0)).unsqueeze(1)
        x = torch.cat([g, ent], dim=1)
        pad = torch.cat([torch.zeros(B, 1, dtype=torch.bool, device=x.device), ~entity_mask], dim=1)
        h = self.norm(self.encoder(x, src_key_padding_mask=pad))
        hg, he = h[:, 0], h[:, 1:]
        value = torch.tanh(self.value_head(hg).squeeze(-1))

        # pointers: gather entity outputs (flat index), unknown embedding for -1
        P = ptr_idx.shape[2]
        valid = ptr_idx >= 0
        flat = (torch.arange(B, device=x.device).view(B, 1, 1) * nE + ptr_idx.clamp(min=0)).reshape(-1)
        gathered = he.reshape(B * nE, -1).index_select(0, flat).view(B, nA, P, -1)
        gathered = torch.where(valid.unsqueeze(-1), gathered, self.unknown.to(gathered.dtype).view(1, 1, 1, -1))
        msg = gathered + self.role_emb(ptr_role) + self.ptr_val(ptr_val.unsqueeze(-1))
        used = (ptr_role > 0).to(msg.dtype).unsqueeze(-1)
        pooled = (msg * used).sum(2) / used.sum(2).clamp(min=1.0)
        if self.base is None:
            a = self.act_proj(actions) + pooled + hg.unsqueeze(1)
        else:
            a = self.act_proj(actions[..., :self.base_A].contiguous())
            if self.act_x is not None:
                a = a + self.act_x(actions[..., self.base_A:].contiguous())
            a = a + pooled + hg.unsqueeze(1)
        logits = self.policy_head(a).squeeze(-1).float()
        logits = logits.masked_fill(~action_mask, float("-inf"))
        out = (value.float(), logits)
        if return_aux:
            out = out + (self.aux_outputs(hg),)
        if return_hid:
            out = out + (self.hid_head(he).float() if self.hid_head is not None else None,)
        return out

    def aux_outputs(self, hg: torch.Tensor) -> torch.Tensor | None:
        """(B, aux) auxiliary values from the global token (AUX_NAMES order when aux == 6), or None without the head."""
        if self.aux_head is None:
            return None
        raw = self.aux_head(hg).float()
        if raw.shape[-1] != len(AUX_NAMES):
            return raw
        return torch.cat([torch.tanh(raw[:, :1]), raw[:, 1:5], torch.sigmoid(raw[:, 5:])], dim=-1)


def batch_to_torch(b: dict, device) -> dict:
    keys = ["global", "entities", "card_idx", "entity_mask", "actions", "action_mask", "ptr_idx", "ptr_role", "ptr_val"]
    out = {k: torch.from_numpy(b[k]).to(device, non_blocking=True) for k in keys}
    for k in ("pi", "z", "q"):
        if k in b:
            out[k] = torch.from_numpy(b[k]).to(device, non_blocking=True)
    return out


def forward_batch(model: RiftNet, t: dict, return_aux: bool = False, return_hid: bool = False):
    if return_aux or return_hid:
        return model(t["global"], t["entities"], t["card_idx"], t["entity_mask"], t["actions"], t["action_mask"],
                     t["ptr_idx"], t["ptr_role"], t["ptr_val"], return_aux=return_aux, return_hid=return_hid)
    return model(t["global"], t["entities"], t["card_idx"], t["entity_mask"], t["actions"], t["action_mask"],
                 t["ptr_idx"], t["ptr_role"], t["ptr_val"])


def build_from_checkpoint(ck: dict, card_static: np.ndarray) -> RiftNet:
    m = RiftNet(ck["model_cfg"], card_static)
    m.load_state_dict(ck["model"])
    return m


def count_params(m: nn.Module) -> int:
    return sum(p.numel() for p in m.parameters())
