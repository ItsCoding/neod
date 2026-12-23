# Writes ../reference.json: what each model's reference implementation (sentence-transformers, full precision, as its model card
# uses it) says for five texts. Run once, in a throwaway Python container; the bench image has no Python. See run-reference.sh.
import json
import sys

import sentence_transformers
import torch
import transformers
from sentence_transformers import SentenceTransformer

MODELS = {
    "e5-small": ("intfloat/multilingual-e5-small", "614241f622f53c4eeff9890bdc4f31cfecc418b3"),
    "granite-107m": ("ibm-granite/granite-embedding-107m-multilingual", "d6cffd338414d6a1c1f5decfad5fec62eebc90d5"),
    "arctic-m-v2": ("Snowflake/snowflake-arctic-embed-m-v2.0", "95c2741480856aa9666782eb4afe11959938017f"),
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
    return text


def main(out):
    torch.set_num_threads(4)
    result = {
        "generatedWith": {
            "torch": torch.__version__,
            "transformers": transformers.__version__,
            "sentence-transformers": sentence_transformers.__version__,
        },
        "texts": [{"role": role, "text": text} for role, text in TEXTS],
        "models": {},
    }
    for name, (repo, revision) in MODELS.items():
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
        ids = [model.tokenizer(s, truncation=True, max_length=model.max_seq_length)["input_ids"] for s in strings]
        result["models"][name] = {
            "repo": repo,
            "revision": revision,
            "maxTokens": model.max_seq_length,
            "tokenIds": ids,
            "vectors": [[round(float(x), 6) for x in row] for row in vectors],
        }
        print(name, model.max_seq_length, [len(i) for i in ids], flush=True)
        del model
    with open(out, "w", encoding="utf-8") as file:
        json.dump(result, file, ensure_ascii=False, separators=(",", ":"))
        file.write("\n")


main(sys.argv[1])
