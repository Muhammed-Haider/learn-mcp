// Vite's ?raw imports for Markdown: the Worker bundles the skill files
// (src/skills/) this way, because it has no file system. The tests load the
// policy documents the same way.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
