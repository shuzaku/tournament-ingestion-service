// Downloads a tournament image and re-uploads it to Cloudinary, returning a
// stable res.cloudinary.com URL.
//
// Why this exists: Liquipedia's file CDN blocks cross-origin hotlinking —
// confirmed live (user report, Aug 2026): a tournament card on
// fighters-edge.com pointed straight at a `Special:FilePath/...` URL and
// rendered Liquipedia's "Sorry, hotlinking images is not allowed" placeholder
// instead of the real image, even though the exact same URL loads fine when
// navigated to directly. That's Referer-based hotlink protection — direct
// navigation sends no Referer, but an <img> embedded on another site does,
// and gets blocked. A server-side download (this module) also sends no
// Referer, so it isn't blocked; re-hosting on Cloudinary then makes the image
// embeddable from fighters-edge.com like any other asset. start.gg images are
// mirrored the same way for consistency (and so the site doesn't depend on
// start.gg's CDN staying up/unchanged).
const axios = require('axios');
const cloudinary = require('cloudinary').v2;

let configured = false;

function ensureConfigured() {
  if (configured) return;
  const cloud_name = process.env.CLOUDINARY_CLOUD_NAME;
  const api_key = process.env.CLOUDINARY_API_KEY;
  const api_secret = process.env.CLOUDINARY_API_SECRET;
  if (!cloud_name || !api_key || !api_secret) {
    throw new Error(
      'CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET must be set ' +
      '(see .env.example) to mirror tournament images to Cloudinary.'
    );
  }
  cloudinary.config({ cloud_name, api_key, api_secret });
  configured = true;
}

// Cloudinary public_ids are organized as folders by `/` — this keeps that
// readable and strips characters Cloudinary/URLs don't like, per path segment
// (so a Liquipedia page title like "Community Effort Orlando/2025/GGST"
// becomes "community-effort-orlando/2025/ggst").
function slugifyForCloudinary(input) {
  return String(input || '')
    .trim()
    .split('/')
    .map((segment) =>
      segment
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
    )
    .filter(Boolean)
    .join('/');
}

async function downloadImageBuffer(sourceUrl) {
  const headers = {};
  // Liquipedia's API terms of use require this UA on every request; reusing
  // it here for the image download too (not just the JSON API calls).
  if (sourceUrl.includes('liquipedia.net') && process.env.LIQUIPEDIA_USER_AGENT) {
    headers['User-Agent'] = process.env.LIQUIPEDIA_USER_AGENT;
  }

  const response = await axios.get(sourceUrl, {
    responseType: 'arraybuffer',
    headers,
    timeout: 20000,
    maxRedirects: 5,
  });

  const contentType = response.headers['content-type'] || 'image/png';
  return { buffer: Buffer.from(response.data), contentType };
}

// Returns the Cloudinary secure_url, or null if sourceUrl is falsy. Throws on
// download/upload failure — callers should catch and treat as "couldn't
// mirror this one" rather than failing the whole tournament.
async function mirrorImageToCloudinary(sourceUrl, { folder = 'Tournaments', publicId } = {}) {
  if (!sourceUrl) return null;
  ensureConfigured();

  const { buffer, contentType } = await downloadImageBuffer(sourceUrl);
  const dataUri = `data:${contentType};base64,${buffer.toString('base64')}`;

  const result = await cloudinary.uploader.upload(dataUri, {
    folder,
    public_id: publicId ? slugifyForCloudinary(publicId) : undefined,
    // Idempotent: if this exact public_id was already uploaded (e.g. this ran
    // before but the DB write failed after), reuse it instead of re-uploading.
    overwrite: false,
    resource_type: 'image',
  });

  return result.secure_url;
}

// True for any URL already hosted on Cloudinary — used to skip re-mirroring
// (and the download+upload cost that comes with it) on repeat runs.
function isAlreadyMirrored(url) {
  return Boolean(url) && url.includes('res.cloudinary.com');
}

module.exports = { mirrorImageToCloudinary, isAlreadyMirrored, slugifyForCloudinary };
