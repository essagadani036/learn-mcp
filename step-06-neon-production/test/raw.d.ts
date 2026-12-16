// Vite serves text files imported with ?raw as their contents.
declare module "*?raw" {
  const content: string;
  export default content;
}
