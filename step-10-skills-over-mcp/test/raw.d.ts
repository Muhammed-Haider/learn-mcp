// Vite's ?raw imports: a file's text as a string. The search tests load the
// real policy documents this way, since the Workers runtime has no file system.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
