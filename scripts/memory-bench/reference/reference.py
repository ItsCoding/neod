# Adds to ../reference.json what a model's reference implementation (sentence-transformers, full precision, as its model card
# uses it) says for five texts. Run once per model, in a throwaway Python container; the bench image has no Python. See
# run-reference.sh. Usage: reference.py <reference.json> <model>...
import json
import os
import sys

import sentence_transformers
import torch
import transformers
from sentence_transformers import SentenceTransformer

MODELS = {
    "e5-small": ("intfloat/multilingual-e5-small", "614241f622f53c4eeff9890bdc4f31cfecc418b3"),
    "granite-107m": ("ibm-granite/granite-embedding-107m-multilingual", "d6cffd338414d6a1c1f5decfad5fec62eebc90d5"),
    "arctic-m-v2": ("Snowflake/snowflake-arctic-embed-m-v2.0", "95c2741480856aa9666782eb4afe11959938017f"),
    "bekko-a25m": ("hotchpotch/bekko-embedding-v1-a25m", "44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c"),
    "gemma-2": ("google/embeddinggemma-2", "f9972ac22e696a105c482202646979e33e4b5a1e"),
}
CODE = """/** The Wake-on-LAN magic packet: 6 x 0xFF, then the MAC 16 times. */
export function magicPacket(mac: string): Uint8Array {
\tconst bytes = mac.split(":").map((h) => Number.parseInt(h, 16));
\tconst packet = new Uint8Array(102).fill(0xff);
\tfor (let i = 6; i < 102; i++) packet[i] = bytes[(i - 6) % 6] as number;
\treturn packet;
}
"""
# Longer than 512 tokens, so that the cut at a model's maximum length is compared too.
LONG = "".join(f"\t0x{n:04x}, /* Eintrag {n}: Wert_{n * 7 % 997} */\n" for n in range(60))
TEXTS = [
    ("query", "Wie lasse ich das Handy kurz vibrieren?"),
    ("passage", "Die Fotosynthese wandelt Lichtenergie in chemische Energie um. Dabei entsteht Sauerstoff – „nebenbei“."),
    ("query", "how to stop a container while nobody uses it"),
    ("passage", CODE),
    ("passage", LONG),
]


def prompted(name, role, text):
    if name == "e5-small":
        return f"{role}: {text}"
    if name == "arctic-m-v2" and role == "query":
        return f"query: {text}"
    if name == "gemma-2":
        return f"task: search result | query: {text}" if role == "query" else f"title: none | text: {text}"
    return text


def main(out, names):
    torch.set_num_threads(4)
    result = {"texts": [{"role": role, "text": text} for role, text in TEXTS], "models": {}}
    if os.path.exists(out):
        with open(out, encoding="utf-8") as file:
            result = json.load(file)
    # The vectors of every model are for the same texts.
    assert result["texts"] == [{"role": role, "text": text} for role, text in TEXTS]
    for name in names:
        repo, revision = MODELS[name]
        options = {"revision": revision, "device": "cpu", "model_kwargs": {"torch_dtype": torch.float32}}
        if name == "arctic-m-v2":
            # The repository brings its own model code; on a CPU the two attention shortcuts have to be off.
            options["trust_remote_code"] = True
            options["config_kwargs"] = {"use_memory_efficient_attention": False, "unpad_inputs": False}
        model = SentenceTransformer(repo, **options)
        model.eval()
        strings = [prompted(name, role, text) for role, text in TEXTS]
        vectors = model.encode(strings, batch_size=1, convert_to_tensor=True, normalize_embeddings=True)
        if name == "arctic-m-v2":
            # The card: cut to 256 numbers (Matryoshka), then normalise again.
            vectors = torch.nn.functional.normalize(vectors[:, :256], p=2, dim=1)
        # One tokenizer says it has no maximum at all; no model here takes more than 8192.
        limit = min(model.max_seq_length or 8192, 8192)
        ids = [model.tokenizer(s, truncation=True, max_length=limit)["input_ids"] for s in strings]
        result["models"][name] = {
            "repo": repo,
            "revision": revision,
            "generatedWith": {
                "torch": torch.__version__,
                "transformers": transformers.__version__,
                "sentence-transformers": sentence_transformers.__version__,
            },
            "maxTokens": limit,
            "tokenIds": ids,
            "vectors": [[round(float(x), 6) for x in row] for row in vectors],
        }
        print(name, limit, [len(i) for i in ids], flush=True)
        del model
        with open(out, "w", encoding="utf-8") as file:
            json.dump(result, file, ensure_ascii=False, separators=(",", ":"))
            file.write("\n")


main(sys.argv[1], sys.argv[2:])
