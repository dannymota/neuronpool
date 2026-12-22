export type Picture = { type: "file"; mediaType: string; url: string; filename?: string };

const LONGEST_SIDE = 1_024;
const MOST_CHARACTERS = 260_000;
export const MOST_PICTURES = 3;

function drawn(source: ImageBitmap, side: number, quality: number): string {
  const scale = Math.min(1, side / Math.max(source.width, source.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const paper = canvas.getContext("2d")!;
  paper.fillStyle = "white";
  paper.fillRect(0, 0, canvas.width, canvas.height);
  paper.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

export async function pictureFrom(file: File): Promise<Picture> {
  const source = await createImageBitmap(file).catch(() => null);
  if (!source) throw new Error(`Can’t read ${file.name || "that file"}. Use a PNG, JPEG or WebP picture.`);
  let side = LONGEST_SIDE;
  let url = drawn(source, side, 0.85);
  while (url.length > MOST_CHARACTERS && side > 256) {
    side = Math.round(side * 0.75);
    url = drawn(source, side, 0.8);
  }
  source.close();
  return { type: "file", mediaType: "image/jpeg", url, filename: file.name };
}
