declare module "*/files.json" {
  const files: { entry: string; style: string; pages: Partial<Record<string, string[]>> };
  export default files;
}
