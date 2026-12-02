// GET /api/cases/[caseId]/thumbnail.jpg
//
// `.jpg` alias for `/api/cases/[caseId]/thumbnail` so CDN edge caches (such as
// Cloudflare's default static-extension caching) automatically cache published
// case thumbnails at the edge worldwide instead of marking them DYNAMIC.

export { GET, runtime, dynamic } from "../thumbnail/route";
