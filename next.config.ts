import type { NextConfig } from 'next';
const config: NextConfig = {
  // @napi-rs/canvas ships a native binary the bundler can't trace into a route's JS bundle.
  // Left external, Node just require()s it directly from node_modules at runtime, same as any
  // other native addon. (dejavu-fonts-ttf's .ttf is handled separately -- see qr-image.ts --
  // since a raw font file isn't something serverExternalPackages can cover at all.)
  serverExternalPackages: ['@napi-rs/canvas'],
  async headers() { return [{source:'/sw.js',headers:[{key:'Content-Type',value:'application/javascript; charset=utf-8'},{key:'Cache-Control',value:'no-cache, no-store, must-revalidate'}]}]; }
};
export default config;
