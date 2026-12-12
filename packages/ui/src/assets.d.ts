// What the package's own modules import besides code, as the Vite apps that bundle it serve them: an asset as its URL,
// and a stylesheet for its side effect.
declare module '*.svg' {
  const url: string;
  export default url;
}

declare module '*.css';
