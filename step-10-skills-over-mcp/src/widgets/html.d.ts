// Vite's ?raw imports: a file's text as a string. The Worker imports the
// built widget HTML this way (resources.ts).
declare module "*.html?raw" {
  const text: string;
  export default text;
}
