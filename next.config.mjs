/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // GCP Cloud Run: minimal Node server image. Cloud Run injects PORT.
  output: "standalone",
  // Cornerstone3D self-hosted viewer support (see components/CornerstoneViewer.tsx).
  // The @cornerstonejs/dicom-image-loader bundles its web workers + WASM codecs
  // internally (v2+), so the only webpack tweaks needed are:
  //   - fs:false  — one transitive dep references node's `fs`
  //   - .wasm as a static asset so the codec binaries resolve at runtime
  // NOTE: this only applies to the default webpack builder — do NOT run with --turbo.
  // Offline voice commands: the ~40 MB model and the recognizer worker change
  // only with scripts/voice-model.sha256 / vosk-browser. Cache them, so a
  // second "mic on" (or a hover warm-up) reads them from disk, not the network.
  async headers() {
    return [
      {
        source: "/voice/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=86400" }],
      },
    ];
  },
  // Firebase Auth custom authDomain reverse proxy so learn.flowrad.ai/__/auth/handler
  // serves the OAuth redirect handler cleanly on our own domain (non-breaking while
  // IDENTITY_AUTH_DOMAIN remains radlearn-app.firebaseapp.com).
  async rewrites() {
    const firebaseOrigin = "https://radlearn-app.firebaseapp.com";
    return [
      {
        source: "/__/auth/:path*",
        destination: `${firebaseOrigin}/__/auth/:path*`,
      },
      {
        source: "/__/firebase/init.json",
        destination: `${firebaseOrigin}/__/firebase/init.json`,
      },
    ];
  },
  webpack: (config) => {
    config.resolve.fallback = { ...config.resolve.fallback, fs: false };
    config.module.rules.push({ test: /\.wasm/, type: "asset/resource" });
    return config;
  },
  // Keep Node-only SDKs out of the webpack graph (R2 / Mongo).
  transpilePackages: ["three", "@react-three/fiber", "@react-three/drei"],
  experimental: {
    serverComponentsExternalPackages: [
      "@aws-sdk/client-s3",
      "@aws-sdk/s3-request-presigner",
      "mongodb",
      "dicom-parser",
      "better-auth",
      "@better-auth/mongo-adapter",
      "@better-auth/memory-adapter",
      // Server-side HTJ2K / JPEG encoders for lib/dicomCdn (emscripten glue
      // finds its .wasm via __dirname, so it must not be bundled).
      "@cornerstonejs/codec-openjph",
      "@cornerstonejs/codec-libjpeg-turbo-8bit",
    ],
    // lib/dicomCdn/encode.ts requires the codecs at runtime by name, which
    // the standalone tracer cannot see. Ship them with every route that can
    // start a conversion (upload, first view via the manifest API).
    outputFileTracingIncludes: {
      "/api/upload": [
        "./node_modules/@cornerstonejs/codec-openjph/**/*",
        "./node_modules/@cornerstonejs/codec-libjpeg-turbo-8bit/**/*",
      ],
      "/api/dicom-cdn/manifest": [
        "./node_modules/@cornerstonejs/codec-openjph/**/*",
        "./node_modules/@cornerstonejs/codec-libjpeg-turbo-8bit/**/*",
      ],
      "/api/admin/warm-bundles": [
        "./node_modules/@cornerstonejs/codec-openjph/**/*",
        "./node_modules/@cornerstonejs/codec-libjpeg-turbo-8bit/**/*",
      ],
      "/library": [
        "./node_modules/@cornerstonejs/codec-openjph/**/*",
        "./node_modules/@cornerstonejs/codec-libjpeg-turbo-8bit/**/*",
      ],
    },
  },
};

export default nextConfig;
