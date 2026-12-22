declare module "*.md" {
  const content: string;
  export default content;
}

declare module "*.sh" {
  const content: string;
  export default content;
}

declare module "*.ps1" {
  const content: string;
  export default content;
}

declare module "*/files.json" {
  const files: { entry: string; style: string; pages: Partial<Record<string, string[]>> };
  export default files;
}
