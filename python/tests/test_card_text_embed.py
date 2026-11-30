"""epyc-3 WP2 (docs/ai/epyc-3-spec.md §4.4): the committed card text embeddings match their recorded hashes and PCA file.

Does not need the model: the re-embed check runs only when the pinned model directory and `transformers` are present
(i.e. from .venv-embed), and is skipped otherwise.
"""
import hashlib
import importlib.util
import json
import math
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("card_text_embed", ROOT / "tools" / "card-text-embed.py")
cte = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cte)

EMB = json.loads((ROOT / "data" / "card-text-embeddings.json").read_text())
PCA_BYTES = (ROOT / "data" / "card-text-pca.json").read_bytes()
PCA = json.loads(PCA_BYTES)


class TestCardTextEmbeddings(unittest.TestCase):
    def test_hashes(self):
        self.assertEqual(hashlib.sha256(PCA_BYTES).hexdigest(), EMB["pca_sha256"])
        texts = cte.texts_by_id(cte.load_cards())
        self.assertEqual(cte.input_sha256({i: texts[i] for i in EMB["vectors"]}), EMB["input_sha256"])
        self.assertEqual(PCA["input_sha256"], EMB["input_sha256"])
        if EMB["model"] == cte.MODEL:
            self.assertEqual(EMB["revision"], cte.REVISION)
            self.assertEqual(EMB["model_sha256"], cte.MODEL_SHA256[cte.REVISION])
        self.assertEqual(EMB["preprocessing"], cte.PREPROCESSING)

    def test_every_card_has_a_vector_or_no_text(self):
        texts = cte.texts_by_id(cte.load_cards())
        self.assertEqual(set(EMB["vectors"]) | set(EMB["none"]), set(texts))
        self.assertFalse(set(EMB["vectors"]) & set(EMB["none"]))
        for i in EMB["none"]:
            self.assertEqual(texts[i], "")
        for i in EMB["vectors"]:
            self.assertNotEqual(texts[i], "")

    def test_dimension_and_scale(self):
        dim = EMB["dim"]
        self.assertEqual(dim, 32)
        self.assertEqual(PCA["dim"], dim)
        self.assertEqual(np.array(PCA["components"]).shape, (dim, len(PCA["mean"])))
        V = np.array(list(EMB["vectors"].values()))
        self.assertEqual(V.shape[1], dim)
        self.assertTrue(np.isfinite(V).all())
        self.assertAlmostEqual(float(V[:, 0].std()), 1.0, delta=1e-3)          # outputs divided by the std of component 0
        self.assertTrue(np.allclose(V, np.round(V, 4), atol=1e-9))           # rounded to 1e-4
        # components orthonormal, signs fixed (largest-magnitude loading positive)
        C = np.array(PCA["components"])
        self.assertTrue(np.allclose(C @ C.T, np.eye(dim), atol=1e-9))
        for row in C:
            self.assertGreater(row[np.argmax(np.abs(row))], 0)

    def test_normalisation(self):
        n = lambda text, typ="Unit", **kw: cte.normalise({"type": typ, "reminderText": text, **kw})
        self.assertEqual(n("[T]: [Add] [C]."), "exhaust: Add power.")
        self.assertEqual(n("Give a unit +2 [S] this turn."), "Give a unit +2 Might this turn.")
        self.assertEqual(n("[1][A], [E]: Draw 1."), "1 energy power, exhaust: Draw 1.")
        self.assertEqual(n("[Reaction][>] I have +1 [M]."), "Reaction: this unit have +1 Might.")
        self.assertEqual(n("When you hold here, draw 1.", "Battlefield"), "When you hold at this battlefield, draw 1.")
        self.assertEqual(n("When a unit moves from here, ready me.", "Gear"), "When a unit moves from this battlefield, ready this gear.")
        self.assertEqual(n("[Equip] [1]", "Gear", attachedText="When I attack, draw 1."), "Equip 1 energy\nWhen the equipped unit attack, draw 1.")
        self.assertEqual(n("", "Rune"), "")
        # reminderText first, text as the fallback
        self.assertEqual(cte.normalise({"type": "Spell", "reminderText": "", "text": "Draw 2."}), "Draw 2.")

    @unittest.skipUnless(cte.model_dir().exists() and importlib.util.find_spec("transformers") is not None,
                         "pinned model or transformers absent (run from .venv-embed to re-embed)")
    def test_reembed_matches(self):
        if EMB["model"] != cte.MODEL:
            self.skipTest("committed vectors are the TF-IDF baseline")
        p = {"mean": np.array(PCA["mean"]), "components": np.array(PCA["components"]), "scale": PCA["scale"]}
        texts = cte.texts_by_id(cte.load_cards())
        ids = sorted(EMB["vectors"])[:: max(1, len(EMB["vectors"]) // 20)][:20]
        V = cte.apply_pca(cte.Embedder()([texts[i] for i in ids]), p)
        diff = float(np.max(np.abs(V - np.array([EMB["vectors"][i] for i in ids]))))
        self.assertLessEqual(diff, cte.DRIFT_TOL)


if __name__ == "__main__":
    unittest.main()
