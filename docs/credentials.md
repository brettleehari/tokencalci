# Getting the keys

**Nothing here is required to use tokencalci.** The calculator, the test suite and
every table in the paper run from committed snapshots with no network and no
credentials at all. Keys only matter if you want to *improve* the numbers.

This project keeps **no shared credentials** — not in the repository, not in CI
secrets. Whoever runs something uses their own key and submits the result as a pull
request. That means no credential to leak or rotate, and every measurement is
attributable to whoever paid for it.

Copy [`.env.example`](../.env.example) to `.env` (gitignored) and fill in only what
you need:

```bash
cp .env.example .env
node --env-file=.env scripts/bench-cloud.mjs --dry-run
```

---

## The short version

| Key | Unlocks | Cost |
|---|---|---|
| `OPENROUTER_API_KEY` | Per-endpoint throughput and latency — closes a claim the paper had to withdraw | **Free to create** |
| `HF_TOKEN` | Gated weights, and the 38-model KV architecture table | **Free** |
| `GITHUB_TOKEN` | Price-history backfill above the anonymous rate limit | **Free** |
| GPU access | The measured throughput sweep | **~$4**, or free — see below |

**Start with `OPENROUTER_API_KEY`.** It is free, takes two minutes, and closes a
named experiment the paper explicitly records as unrun: §13 reports throughput and
latency as 0% disclosed, then withdraws the finding because *"the zeroes measure our
access, not the market's disclosure."* No GPU, no money, real result.

---

## Free keys

### OpenRouter — [openrouter.ai/keys](https://openrouter.ai/keys)

Free to create an account and a key. Reading model and endpoint metadata is free;
only actual inference costs credits, and the benchmark work here does not run
inference through them.

Unlocks: the §13 re-measurement, plus the first real time-to-first-token and
inter-token latency figures, which feed the **goodput** key §12.4 proposes and
currently marks *not modelled*.

### Hugging Face — [huggingface.co/settings/tokens](https://huggingface.co/settings/tokens)

Free. A read token is enough.

Two uses: downloading gated weights (Llama, some Gemma) when benchmarking, and
reading `config.json` to fill in the attention parameters for the **38 catalogue
models still estimated** — see [`kv-architecture-wanted.md`](kv-architecture-wanted.md).

### GitHub — [github.com/settings/tokens](https://github.com/settings/tokens)

Free. Public read scope is enough. Only needed for `npm run refresh:history`, which
makes ~42 API calls against an anonymous limit of 60/hour. In GitHub Actions the
built-in token is used automatically.

---

## GPU access — the paid one, with many routes

The measured sweep is the only contribution that needs hardware. **Check what you
already have before paying for anything** — a lot of people hold credits they have
forgotten about.

### You may already have free GPU time

| Source | What you get | Good for |
|---|---|---|
| **Kaggle Notebooks** | Free weekly GPU hours | A single-GPU concurrency sweep |
| **Google Colab** (free or Pro) | One GPU per session | Single-GPU sweep |
| **Lightning AI** | Free monthly studio credits | Single GPU |
| **Modal** | Free monthly compute credits | Single GPU, scriptable |
| **University / national HPC** | Allocations, often idle | **The full 8-GPU sweep** |
| **NVIDIA Inception** | Cloud credits for startups | Full sweep |
| **AWS / GCP / Azure** free credits, Activate, or research programmes | Varies | Full sweep |
| **GitHub Student Pack** | Bundled cloud credits | Varies |

> **A single GPU is genuinely useful.** The full tensor-parallelism sweep needs 8
> identical cards, but the model is *also* missing a batch-size term entirely — and
> a one-GPU concurrency sweep closes that. See the tiers below.

### Paying for it — pick whichever you can get an account on

The harness talks to **Vast.ai** directly because it is a marketplace with public
pricing, which is also why `--survey` and `--dry-run` need no key. But
`scripts/benchmark-tp.mjs` runs on *any* box with vLLM and some GPUs, so any provider
below works — rent it, run one command, submit the JSON.

| Provider | Notes |
|---|---|
| **[Vast.ai](https://cloud.vast.ai/account/)** | Cheapest in surveys; automated end to end by `npm run bench:cloud`. Marketplace, so no stake in which GPU wins |
| **RunPod** | Simple, per-second billing, community and secure tiers |
| **Lambda** | Clean multi-GPU nodes, usually NVLink |
| **DataCrunch, Jarvislabs, TensorDock, Hyperstack** | Smaller, often cheaper, frequently have spare capacity |
| **Together, Modal, Paperspace** | Easy onboarding, free credits common |
| **Nebius, Scaleway, OVHcloud, CoreWeave** | European and enterprise options |

A live survey on 2026-11-24 found **8× L40S 45GB at $3.73/hr** and no 8× H100 SXM
offers at all — which is why the picker chooses on *fit and price*, never on a GPU
name. Run `npm run bench:cloud -- --survey` to see today's market; it needs no
account.

---

## What you can contribute at each hardware tier

| You have | Run | What it closes |
|---|---|---|
| **No GPU** | `npm run bench:cloud -- --survey` | Nothing, but you can see the cost before deciding |
| **1 GPU** (free tier) | `--tp 1 --conc 1,8,32,64,128,256` | **The missing batch-size term** — a real gap, independent of parallelism |
| **2–4 GPUs** | `--tp 1,2,4` | Partial scaling evidence |
| **8 identical GPUs** | the full default sweep | **§6's tensor-parallelism claim**, the paper's weakest |

Any of these is worth submitting. A single-GPU concurrency curve on a free Kaggle
session is a genuine contribution, because the model has no concurrency term at all.

---

## Collaboration, if you have more than a key

Some things are worth more than compute:

- **A lab or company with idle multi-GPU capacity.** One hour, repeated monthly,
  turns the weakest layer into the strongest. See
  [`benchmark-protocol.md`](benchmark-protocol.md).
- **A GPU provider or neocloud.** Credits in exchange for your hardware appearing in
  an independent, cited comparison. Terms are non-negotiable and in
  [`GOVERNANCE.md`](../GOVERNANCE.md): credits only, no editorial input, you do not
  choose the models or the timing, and **every result publishes regardless of
  outcome**, including ones unflattering to you. Disclosed before the first number
  produced under it appears.
- **Researchers.** Substantive research earns **co-authorship** on the next version
  of the paper, agreed before the work starts — see [`CONTRIBUTING.md`](../CONTRIBUTING.md).

Open a [Discussion](https://github.com/brettleehari/tokencalci/discussions) or email
the address in [`CITATION.cff`](../CITATION.cff).

---

## Submitting what you measured

```bash
node --env-file=.env scripts/benchmark-tp.mjs --tp 1 --conc 1,8,32,64,128,256
npm run bench:validate -- data/benchmarks/<your-file>.json
npm run bench:ingest   -- data/benchmarks/<your-file>.json   # what it does to the paper
```

Then open a pull request with the JSON. CI validates every submission: it checks the
environment is fully recorded — **including the interconnect, since NVLink and PCIe
answer different questions about tensor parallelism** — that the numbers are
internally consistent, and that throughput behaves the way continuous batching
behaves.

A result becomes `verified` when a **second person reproduces the same configuration
independently**. Until then it is one machine on one day, and is labelled as such.

**A submission that contradicts the paper is more welcome than one that confirms it.**
The published record has been corrected by readers repeatedly, and that history is in
git.
