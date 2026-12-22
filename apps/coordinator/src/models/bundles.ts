import type { FilePart, ModelKind } from "@neuronpool/shared";

export type BundleFile = { part: FilePart; repo: string; file: string };
export type Bundle = { id: string; name: string; kind: ModelKind; maker: string; about: string; files: BundleFile[]; size?: string };

const QWEN_TEXT_PART: BundleFile = { part: "llm", repo: "unsloth/Qwen3-4B-Instruct-2507-GGUF", file: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf" };
const UMT5: BundleFile = { part: "t5xxl", repo: "city96/umt5-xxl-encoder-gguf", file: "umt5-xxl-encoder-Q4_K_M.gguf" };

function withEars(repo: string, model: string, sound: string): BundleFile[] {
  return [
    { part: "model", repo, file: model },
    { part: "mmproj", repo, file: sound },
  ];
}

export const BUNDLES: readonly Bundle[] = [
  {
    id: "hexgrad/kokoro-82m",
    name: "Kokoro 82M",
    kind: "speech",
    maker: "hexgrad",
    about: "Reads text aloud in English. Small enough for any computer.",
    files: withEars("ggml-org/Kokoro-82M-GGUF", "Kokoro-82M-F32.gguf", "mmproj-Kokoro-82M-F16.gguf"),
  },
  {
    id: "qwen/qwen3-tts-12hz-1.7b-base",
    name: "Qwen3 TTS 1.7B",
    kind: "speech",
    maker: "qwen",
    about: "Reads text aloud in ten languages.",
    files: withEars("ggml-org/Qwen3-TTS-12Hz-1.7B-Base-GGUF", "Qwen3-TTS-12Hz-1.7B-Base-Q8_0.gguf", "mmproj-Qwen3-TTS-12Hz-1.7B-Base-Q8_0.gguf"),
  },
  {
    id: "nomic-ai/nomic-embed-text-v1.5",
    name: "Nomic Embed Text 1.5",
    kind: "embed",
    maker: "nomic-ai",
    about: "Finds English documents by meaning. Small enough for any computer.",
    files: [{ part: "model", repo: "nomic-ai/nomic-embed-text-v1.5-GGUF", file: "nomic-embed-text-v1.5.Q8_0.gguf" }],
  },
  {
    id: "qwen/qwen3-embedding-0.6b",
    name: "Qwen3 Embedding 0.6B",
    kind: "embed",
    maker: "qwen",
    about: "Finds documents by meaning in over 100 languages, code included.",
    files: [{ part: "model", repo: "Qwen/Qwen3-Embedding-0.6B-GGUF", file: "Qwen3-Embedding-0.6B-Q8_0.gguf" }],
  },
  {
    id: "baai/bge-m3",
    name: "BGE M3",
    kind: "embed",
    maker: "baai",
    about: "Finds long documents by meaning in over 100 languages.",
    files: [{ part: "model", repo: "ggml-org/bge-m3-Q8_0-GGUF", file: "bge-m3-q8_0.gguf" }],
  },
  {
    id: "qwen/qwen3-asr-0.6b",
    name: "Qwen3 ASR 0.6B",
    kind: "transcribe",
    maker: "qwen",
    about: "Writes down speech in 30 languages. Small and quick.",
    files: withEars("ggml-org/Qwen3-ASR-0.6B-GGUF", "Qwen3-ASR-0.6B-Q8_0.gguf", "mmproj-Qwen3-ASR-0.6B-Q8_0.gguf"),
  },
  {
    id: "qwen/qwen3-asr-1.7b",
    name: "Qwen3 ASR 1.7B",
    kind: "transcribe",
    maker: "qwen",
    about: "Writes down speech in 30 languages with fewer mistakes.",
    files: withEars("ggml-org/Qwen3-ASR-1.7B-GGUF", "Qwen3-ASR-1.7B-Q8_0.gguf", "mmproj-Qwen3-ASR-1.7B-Q8_0.gguf"),
  },
  {
    id: "mistralai/voxtral-mini-3b-2507",
    name: "Voxtral Mini 3B",
    kind: "transcribe",
    maker: "mistralai",
    about: "Writes down speech and understands what was said.",
    files: withEars("ggml-org/Voxtral-Mini-3B-2507-GGUF", "Voxtral-Mini-3B-2507-Q4_K_M.gguf", "mmproj-Voxtral-Mini-3B-2507-Q8_0.gguf"),
  },
  {
    id: "tongyi-mai/z-image-turbo",
    name: "Z-Image Turbo",
    kind: "image",
    maker: "alibaba",
    about: "Makes detailed pictures and writes text in them.",
    files: [
      { part: "model", repo: "unsloth/Z-Image-Turbo-GGUF", file: "z-image-turbo-Q4_K_M.gguf" },
      QWEN_TEXT_PART,
      { part: "vae", repo: "Comfy-Org/z_image_turbo", file: "split_files/vae/ae.safetensors" },
    ],
  },
  {
    id: "black-forest-labs/flux.2-klein-4b",
    name: "FLUX.2 klein 4B",
    kind: "image",
    maker: "black-forest-labs",
    about: "Makes pictures in four quick steps.",
    files: [
      { part: "model", repo: "unsloth/FLUX.2-klein-4B-GGUF", file: "flux-2-klein-4b-Q4_K_M.gguf" },
      QWEN_TEXT_PART,
      { part: "vae", repo: "Comfy-Org/flux2-klein-4B", file: "split_files/vae/flux2-vae.safetensors" },
    ],
  },
  {
    id: "stable-diffusion-v1-5/stable-diffusion-v1-5",
    name: "Stable Diffusion 1.5",
    size: "512x512",
    kind: "image",
    maker: "stability",
    about: "Makes small pictures on almost any computer.",
    files: [{ part: "model", repo: "second-state/stable-diffusion-v1-5-GGUF", file: "stable-diffusion-v1-5-pruned-emaonly-Q4_0.gguf" }],
  },
  {
    id: "wan-ai/wan2.1-t2v-1.3b",
    name: "Wan 2.1 1.3B",
    kind: "video",
    maker: "alibaba",
    about: "Makes two-second videos from a description.",
    files: [
      { part: "model", repo: "Comfy-Org/Wan_2.1_ComfyUI_repackaged", file: "split_files/diffusion_models/wan2.1_t2v_1.3B_fp16.safetensors" },
      UMT5,
      { part: "vae", repo: "Comfy-Org/Wan_2.1_ComfyUI_repackaged", file: "split_files/vae/wan_2.1_vae.safetensors" },
    ],
  },
  {
    id: "fastvideo/fastwan2.2-ti2v-5b",
    name: "FastWan 2.2 5B",
    kind: "video",
    maker: "alibaba",
    about: "Makes five-second videos in a few quick steps.",
    files: [
      { part: "model", repo: "PatiPix/FastWan2.2-TI2V-5B-GGUF", file: "FastWan2.2-TI2V-5B-Q6_K.gguf" },
      UMT5,
      { part: "vae", repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged", file: "split_files/vae/wan2.2_vae.safetensors" },
    ],
  },
];

export function usualSize(id: string): string | undefined {
  return BUNDLES.find((bundle) => bundle.id === id)?.size;
}
