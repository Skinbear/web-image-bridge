/** esbuild hands the text of a style sheet to the program. */
declare module '*.css' {
  const text: string;
  export default text;
}
