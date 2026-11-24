#!/usr/bin/env bash
# Build (unless SKIP_BUILD=1) and deploy the Next.js app to Cloud Run.
# The DICOM store, VPC, and Cloud NAT must already exist (deploy/gcp/setup.sh).
# Required secret versions: GEMINI_API_KEY, BETTER_AUTH_SECRET, MONGODB_URI,
# and radlearn-trusted-proxy-secret (runtime env TRUSTED_PROXY_SECRET).
# Plain runtime settings must satisfy ENV_SCHEMA.md.
# Cloud Run refuses to boot the JSON store: MONGODB_URI is mandatory.
#
# Env policy — do not hardcode a downgrade:
#   Exported shell variables override the live service.
#   Unset variables keep the value already on the service.
#   Only a missing service value falls through to the defaults below.
#   DEMO_AUTH_ENABLED=1
#   DEMO_AUTH_MAX_ROLE=author
#   GEMINI_MODEL=gemini-3.8-flash
#   GEMINI_LIVE_MODEL=gemini-3.8-live
#   gemini-live-2.5-flash-native-audio is refused unless
#   ALLOW_STALE_GEMINI_LIVE_MODEL=1.
#   Flags are --update-env-vars, so a console-set variable this script does
#   not mention is left alone. See docs/GCP_CLOUD_RUN.md.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# shellcheck source=resolve-deploy-env.sh
source "$(dirname "$0")/resolve-deploy-env.sh"
PROJECT_ID=${PROJECT_ID:-radlearn-app}
REGION=${REGION:-europe-west2}
SERVICE=${SERVICE:-radlearn}
DATASET=${DATASET:-radlearn}
STORE=${STORE:-radlearn-dicom}
REPO=${REPO:-radlearn}
SA_NAME=${SA_NAME:-radlearn-app}
SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
NETWORK=${NETWORK:-radlearn}
SUBNET=${SUBNET:-radlearn-run}
VPC_EGRESS=${VPC_EGRESS:-all-traffic}
MIN_INSTANCES=${MIN_INSTANCES:-1}
MAX_INSTANCES=${MAX_INSTANCES:-10}
MONGODB_DB=${MONGODB_DB:-radlearn}
IMAGE=${IMAGE:-"${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/app:latest"}

# The Worker env name stays TRUSTED_PROXY_SECRET. Secret Manager already holds
# that value as radlearn-trusted-proxy-secret; do not look up or create a
# second secret under the env-var name.
PROXY_SECRET_ID=radlearn-trusted-proxy-secret
for name in GEMINI_API_KEY BETTER_AUTH_SECRET MONGODB_URI "${PROXY_SECRET_ID}"; do
  if ! gcloud secrets versions describe latest --secret="${name}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    echo "Missing secret version: ${name}. Add it before deploy (docs/GCP_CLOUD_RUN.md)." >&2
    exit 1
  fi
done

if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  gcloud auth configure-docker "${REGION}-docker.pkg.dev" --quiet
  docker build --build-arg GIT_SHA="$(git -C "${ROOT}" rev-parse --short HEAD 2>/dev/null || true)" -t "${IMAGE}" "${ROOT}"
  docker push "${IMAGE}"
fi

declare -A EXISTING=()
if SERVICE_JSON=$(gcloud run services describe "${SERVICE}" \
  --project="${PROJECT_ID}" --region="${REGION}" --format=json 2>/dev/null); then
  while IFS=$'\t' read -r key value; do
    [[ -n "$key" ]] && EXISTING["$key"]="$value"
  done < <(printf '%s' "${SERVICE_JSON}" | cloud_run_env_tsv)
fi

env_get() {
  local key="$1"
  local default="$2"
  local existing="${EXISTING[$key]-}"
  local value
  value="$(resolve_deploy_env "$key" "$default" "$existing")"
  if [[ "$key" == "GEMINI_LIVE_MODEL" ]]; then
    value="$(guard_gemini_live_model "$value" "$existing")"
  fi
  printf '%s' "$value"
}

ENV_VARS="NODE_ENV=production"
ENV_VARS+=",DICOMWEB_BACKEND=$(env_get DICOMWEB_BACKEND healthcare)"
ENV_VARS+=",HEALTHCARE_PROJECT=$(env_get HEALTHCARE_PROJECT "${PROJECT_ID}")"
ENV_VARS+=",HEALTHCARE_LOCATION=$(env_get HEALTHCARE_LOCATION "${REGION}")"
ENV_VARS+=",HEALTHCARE_DATASET=$(env_get HEALTHCARE_DATASET "${DATASET}")"
ENV_VARS+=",HEALTHCARE_DICOM_STORE=$(env_get HEALTHCARE_DICOM_STORE "${STORE}")"
ENV_VARS+=",MONGODB_DB=$(env_get MONGODB_DB "${MONGODB_DB}")"
ENV_VARS+=",GEMINI_MODEL=$(env_get GEMINI_MODEL gemini-3.8-flash)"
ENV_VARS+=",GEMINI_TTS_MODEL=$(env_get GEMINI_TTS_MODEL gemini-3.8-flash-tts)"
ENV_VARS+=",GEMINI_TTS_VOICE=$(env_get GEMINI_TTS_VOICE Kore)"
ENV_VARS+=",GEMINI_LIVE_MODEL=$(env_get GEMINI_LIVE_MODEL gemini-3.8-live)"
ENV_VARS+=",GEMINI_TIMEOUT_MS=$(env_get GEMINI_TIMEOUT_MS 45000)"
ENV_VARS+=",VOICE_LATENCY_BUDGET_MS=$(env_get VOICE_LATENCY_BUDGET_MS 1200)"
ENV_VARS+=",ELEVENLABS_TTS_MODEL=$(env_get ELEVENLABS_TTS_MODEL eleven_multilingual_v2)"
ENV_VARS+=",FRAME_CACHE_WAIT_MS=$(env_get FRAME_CACHE_WAIT_MS 25)"
ENV_VARS+=",DEMO_AUTH_ENABLED=$(env_get DEMO_AUTH_ENABLED 0)"
ENV_VARS+=",DEMO_AUTH_MAX_ROLE=$(env_get DEMO_AUTH_MAX_ROLE student)"
ENV_VARS+=",GCS_OBJECT_BUCKET=$(env_get GCS_OBJECT_BUCKET radlearn-app-case-media)"
ENV_VARS+=",DICOM_CDN_BUILD=$(env_get DICOM_CDN_BUILD off)"
ENV_VARS+=",SESSION_COOKIE_DOMAIN=$(env_get SESSION_COOKIE_DOMAIN .flowrad.ai)"
PUBLIC_URL=$(env_get BETTER_AUTH_URL "")
if [[ -z "${PUBLIC_URL}" ]]; then
  echo "Missing required variable: BETTER_AUTH_URL. Configure the public origin before first boot (docs/radlearn/ENV_SCHEMA.md)." >&2
  exit 1
fi
ENV_VARS+=",BETTER_AUTH_URL=${PUBLIC_URL}"

IDENTITY_API_KEY_VAL=$(env_get IDENTITY_API_KEY "")
IDENTITY_PROJECT_ID_VAL=$(env_get IDENTITY_PROJECT_ID "")
IDENTITY_AUTH_DOMAIN_VAL=$(env_get IDENTITY_AUTH_DOMAIN "")
[[ -n "${IDENTITY_API_KEY_VAL}" ]] && ENV_VARS+=",IDENTITY_API_KEY=${IDENTITY_API_KEY_VAL}"
[[ -n "${IDENTITY_PROJECT_ID_VAL}" ]] && ENV_VARS+=",IDENTITY_PROJECT_ID=${IDENTITY_PROJECT_ID_VAL}"
[[ -n "${IDENTITY_AUTH_DOMAIN_VAL}" ]] && ENV_VARS+=",IDENTITY_AUTH_DOMAIN=${IDENTITY_AUTH_DOMAIN_VAL}"
# Private object bucket configuration is administered separately; see ENV_SCHEMA.md.
# No R2/HMAC variables are needed by Cloud Run. Unmentioned env is preserved.

# Converted-DICOM delivery (docs/DICOM_CDN_REPORT.md). Off unless the bucket is set.
if [[ -n "${DICOM_CDN_BUCKET:-}" ]]; then
  ENV_VARS+=",DICOM_CDN_BUCKET=${DICOM_CDN_BUCKET}"
  if [[ -n "${DICOM_CDN_URL:-}" ]]; then
    ENV_VARS+=",DICOM_CDN_URL=${DICOM_CDN_URL}"
    ENV_VARS+=",DICOM_CDN_KEY_NAME=$(env_get DICOM_CDN_KEY_NAME radlearn-dicom-1)"
  fi
fi

SECRETS="GEMINI_API_KEY=GEMINI_API_KEY:latest"
SECRETS+=",BETTER_AUTH_SECRET=BETTER_AUTH_SECRET:latest"
SECRETS+=",MONGODB_URI=MONGODB_URI:latest"
SECRETS+=",TRUSTED_PROXY_SECRET=${PROXY_SECRET_ID}:latest"
SESSION_SECRET_ID=flowrad-viewer-session-secret
if gcloud secrets versions describe latest --secret="${SESSION_SECRET_ID}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  SECRETS+=",SESSION_SECRET=${SESSION_SECRET_ID}:latest"
elif [[ -n "${IDENTITY_API_KEY_VAL}" || -n "${IDENTITY_PROJECT_ID_VAL}" ]]; then
  echo "Missing secret version: ${SESSION_SECRET_ID}. Required for SESSION_SECRET when IDENTITY_* SSO is enabled." >&2
  exit 1
fi
for name in GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET ELEVENLABS_API_KEY DICOM_CDN_KEY; do
  if gcloud secrets versions describe latest --secret="${name}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    SECRETS+=",${name}=${name}:latest"
  fi
done

gcloud run deploy "${SERVICE}" \
  --project="${PROJECT_ID}" \
  --region="${REGION}" \
  --image="${IMAGE}" \
  --service-account="${SA_EMAIL}" \
  --port=8080 \
  --cpu=2 \
  --memory=2Gi \
  --min-instances="${MIN_INSTANCES}" \
  --max-instances="${MAX_INSTANCES}" \
  --concurrency=40 \
  --timeout=300 \
  --cpu-boost \
  --no-cpu-throttling \
  --execution-environment=gen2 \
  --network="${NETWORK}" \
  --subnet="${SUBNET}" \
  --vpc-egress="${VPC_EGRESS}" \
  --ingress=all \
  --allow-unauthenticated \
  --labels=app=radlearn,role=web \
  --startup-probe="initialDelaySeconds=5,timeoutSeconds=3,periodSeconds=5,failureThreshold=24,httpGet.port=8080,httpGet.path=/api/healthz" \
  --update-env-vars="${ENV_VARS}" \
  --set-secrets="${SECRETS}"

URL=$(gcloud run services describe "${SERVICE}" \
  --project="${PROJECT_ID}" --region="${REGION}" \
  --format='value(status.url)')

# BETTER_AUTH_URL was validated before deployment; never derive it after boot.

echo
echo "App: ${URL:-"(url pending)"}"
echo "Set the Google OAuth redirect to \${BETTER_AUTH_URL}/api/auth/callback/google"
echo "DICOM: browser → ${URL}/api/dicomweb → Healthcare store ${STORE} in ${REGION}"
