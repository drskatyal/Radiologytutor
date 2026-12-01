#!/usr/bin/env python3
"""
scripts/render-case-keyframes.py

Zero-PHI DICOM keyframe & multi-plane contact-sheet renderer for Codex Vision
annotation (`codex exec -i <png>`).

Features:
- Looks up Drive folder from `.local-data/onepacs-drive-catalog.json` and
  uploaded metadata (`uploadedSlices`, `modality`, `system`, `seriesInstanceUIDs`)
  from `.local-data/gcp-upload-checkpoint.json`.
- Replicates `lib/dicomClinicalFilter.ts` and `scripts/bulk-upload-gcp.ts`
  non-diagnostic filtering (drops US, SC/OT/SR/PR/PDF/etc., SamplesPerPixel>1,
  BurnedInAnnotation=YES, color/RGB screenshots, dose/req/tech sheets, tiny icons).
- Maps raw Drive `SeriesInstanceUID` deterministically to the de-identified GCP
  `seriesInstanceUID` (`lib/teachingDeidentify.ts` `remapTeachingUid`).
- Inspects ALL diagnostic series across up to 3 orthogonal planes
  (`axial`, `sagittal`, `coronal`) inferred from `ImageOrientationPatient` and
  `SeriesDescription`, always prioritizing the GCP-uploaded series per plane.
- Applies proper clinical windowing:
  - CT Chest/Lung: Lung (1500/-600) + Soft Tissue (350/50) dual-window mid-slice
  - CT Neuro: Brain (80/40) + Bone (2500/500) dual-window mid-slice
  - CT MSK/Spine: Bone (2000/400)
  - CT Abdomen/Pelvis/GU: Abdomen (400/50)
  - CT Angiography/CTA: Angio (700/200)
  - CT Default: Soft Tissue (350/50)
  - MR / CR / DX: 2nd-98th percentile contrast stretch (respecting MONOCHROME1
    inversion for X-Rays).
- Renders strictly ZERO-PHI PNGs (no patient/study/date/diagnosis/filename text;
  only numeric coordinate grid labels `0.2, 0.4, 0.6, 0.8` along outer edges,
  0-based slice indices `S0..S19`, plane tag, and window preset name).
- Prints compact JSON to stdout with top-level `caseId`, `modality`, `sliceCount`,
  `images[]`, and per-plane `planes[]` metadata.

Usage:
  python scripts/render-case-keyframes.py --case-id <caseId> --out-dir <dir>
  python scripts/render-case-keyframes.py --batch 10 --out-dir <dir>
"""

from __future__ import annotations

import argparse
import concurrent.futures
import email
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import pydicom
from PIL import Image, ImageDraw, ImageFont
from pydicom.pixels import apply_voi_lut

# Silence noisy pydicom validation warnings on real clinical headers
pydicom.config.settings.reading_validation_mode = pydicom.config.IGNORE

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CATALOG_PATH = REPO_ROOT / ".local-data" / "onepacs-drive-catalog.json"
DEFAULT_CHECKPOINT_PATH = REPO_ROOT / ".local-data" / "gcp-upload-checkpoint.json"
DEFAULT_ORG_ID = os.environ.get("INGEST_ORG_ID", "org_demo")
DEFAULT_HEALTHCARE_STORE = os.environ.get(
    "HEALTHCARE_DICOMWEB_URL",
    "https://healthcare.googleapis.com/v1/projects/radlearn-app/locations/europe-west2/datasets/radlearn/dicomStores/radlearn-dicom/dicomWeb",
).rstrip("/")

# ---------------------------------------------------------------------------
# Non-diagnostic DICOM filter rules (mirrors lib/dicomClinicalFilter.ts)
# ---------------------------------------------------------------------------
EXCLUDED_MODALITIES = {
    "OT", "SC", "DOC", "SR", "PR", "KO", "REG", "SEG",
    "AU", "ECG", "HD", "FID", "PLAN", "RTSTRUCT", "RTDOSE", "PDF",
}

EXCLUDED_SOP_CLASS_PREFIXES = (
    "1.2.840.10008.5.1.4.1.1.7",     # Secondary Capture
    "1.2.840.10008.5.1.4.1.1.104.",  # Encapsulated PDF / CDA / STL
    "1.2.840.10008.5.1.4.1.1.88.",   # Structured Reports / Dose SR / KO
    "1.2.840.10008.5.1.4.1.1.11.",   # Presentation States
    "1.2.840.10008.5.1.4.1.1.66.",   # Raw Data / Spatial Reg / Fiducials
)

ULTRASOUND_SOP_PREFIXES = (
    "1.2.840.10008.5.1.4.1.1.6.",
    "1.2.840.10008.5.1.4.1.1.3.",
)

NON_DIAGNOSTIC_DESC_RE = re.compile(
    r"\b(?:dose\s*(?:report|info|sheet|summary|record)|radiation\s*dose|ctdi|"
    r"dlp\s*report|patient\s*(?:protocol|info|data|id|card|chart|sheet|"
    r"demographics?|history|consent|intake)|exam\s*(?:summary|protocol|sheet)|"
    r"screen\s*save|screensave|capture\s*screen|requisition|req\s*sheet|"
    r"tech(?:nologist)?\s*(?:sheet|note|notes|worksheet|form)|work\s*sheet|"
    r"worksheet|handwrit|scanned\s*(?:doc|form|sheet|note|paper|order|req)|"
    r"document|paperwork|consent\s*form|order\s*(?:form|sheet)|fax(?:ed)?|"
    r"referral|intake\s*form|questionnaire|phoenix\s*zip|phoenixzip|"
    r"structured\s*report|report\s*page|summary\s*sheet|label\s*sheet|"
    r"billing|insurance|sticker|wristband|id\s*card)\b",
    re.IGNORECASE,
)

NON_DIAGNOSTIC_IMAGE_TYPE_RE = re.compile(
    r"\b(?:SCREEN\s*SAVE|DOSE|SECONDARY\s*CAPTURE|SCAN\s*DOC|REQUISITION)\b",
    re.IGNORECASE,
)

SKIP_EXT_RE = re.compile(
    r"\.(?:json|txt|csv|pdf|xml|html?|png|jpe?g|zip)$",
    re.IGNORECASE,
)

SCOUT_RE = re.compile(
    r"\b(?:scout|localizer|topogram|surview|loc|survey|3\s*plane\s*loc|pilot|scanogram)\b",
    re.IGNORECASE,
)

AXIAL_RE = re.compile(r"\b(?:ax|axial|tra|transverse)\b", re.IGNORECASE)
SAGITTAL_RE = re.compile(r"\b(?:sag|sagittal)\b", re.IGNORECASE)
CORONAL_RE = re.compile(r"\b(?:cor|coronal)\b", re.IGNORECASE)

# ---------------------------------------------------------------------------
# Clinical CT window presets (WW, WL)
# ---------------------------------------------------------------------------
CT_WINDOWS: dict[str, tuple[float, float]] = {
    "Lung": (1500.0, -600.0),
    "Brain": (80.0, 40.0),
    "Subdural": (200.0, 75.0),
    "Bone": (2000.0, 400.0),
    "BoneNeuro": (2500.0, 500.0),
    "Abdomen": (400.0, 50.0),
    "Angio": (700.0, 200.0),
    "Soft Tissue": (350.0, 50.0),
}


@dataclass
class SliceSource:
    """Reference to a diagnostic DICOM slice (loose file, zip entry, or in-memory GCP dataset)."""
    source_type: str  # "file", "zip", or "memory"
    path_or_entry: str
    zip_path: str | None
    raw_series_uid: str
    remapped_series_uid: str
    modality: str
    series_desc: str
    plane: str
    inst_num: float
    slice_loc: float | None
    has_inst_num: bool
    rows: int
    cols: int
    dataset: pydicom.Dataset | None = None


@dataclass
class WindowSpec:
    name: str
    ww: float | None
    wc: float | None


def remap_teaching_uid(original: str, org_id: str = DEFAULT_ORG_ID) -> str:
    """Deterministic UID remapping identical to lib/teachingDeidentify.ts."""
    orig = (original or "").strip()
    if not orig or orig.startswith("1.2.840.10008."):
        return orig
    h = hashlib.sha256()
    h.update(b"radlearn-teaching-uid-v1\x00")
    scope = (org_id or "").strip()
    if scope:
        h.update(scope.encode("utf-8"))
        h.update(b"\x00")
    h.update(orig.encode("utf-8"))
    digest = h.digest()
    n = int.from_bytes(digest[:16], "big")
    return f"2.25.{n}"


def js_round_index(i: int, step: float) -> int:
    """Match JavaScript Math.round(i * step) half-up behavior."""
    return int(math.floor(i * step + 0.5))


def sample_evenly(items: list[Any], target: int) -> list[Any]:
    """Subsample list evenly to `target` items using bulk-upload-gcp.ts spacing."""
    n = len(items)
    if target <= 0 or n <= target:
        return list(items)
    if target == 1:
        return [items[0]]
    step = (n - 1) / (target - 1)
    return [items[js_round_index(i, step)] for i in range(target)]


def sample_indices_evenly(n: int, target: int) -> list[int]:
    """Return `min(n, target)` evenly spaced 0-based indices in `[0, n-1]`."""
    if n <= 0:
        return []
    if target <= 0 or n <= target:
        return list(range(n))
    if target == 1:
        return [0]
    step = (n - 1) / (target - 1)
    indices = [js_round_index(i, step) for i in range(target)]
    # Deduplicate preserving order
    seen: set[int] = set()
    out: list[int] = []
    for idx in indices:
        idx = max(0, min(n - 1, idx))
        if idx not in seen:
            seen.add(idx)
            out.append(idx)
    return out


def pick_key_slice_indices(n: int) -> list[tuple[str, int]]:
    """Pick distinct early / mid / late 0-based slice indices for multi-slice series."""
    if n <= 0:
        return []
    if n == 1:
        return [("mid", 0)]
    if n == 2:
        return [("early", 0), ("late", 1)]
    if n == 3:
        return [("early", 0), ("mid", 1), ("late", 2)]
    early = int(math.floor(0.20 * (n - 1)))
    mid = int(math.floor(0.50 * (n - 1) + 0.5))
    late = int(math.ceil(0.80 * (n - 1)))
    # Guarantee strictly increasing distinct indices
    if mid <= early:
        mid = min(n - 1, early + 1)
    if late <= mid:
        late = min(n - 1, mid + 1)
    if late == mid and early > 0:
        mid -= 1
    return [("early", early), ("mid", mid), ("late", late)]


def infer_plane(ds: pydicom.Dataset, modality: str, series_desc: str) -> str:
    """Infer anatomical plane from ImageOrientationPatient, falling back to description."""
    mod = (modality or "").upper()
    if mod in ("CR", "DX", "MG", "RF"):
        vp = str(getattr(ds, "ViewPosition", "") or "").upper()
        dl = f"{series_desc} {vp}".lower()
        if any(k in dl for k in ("lat", "lateral")):
            return "lateral"
        return "frontal"

    iop = getattr(ds, "ImageOrientationPatient", None)
    if iop is not None and len(iop) == 6:
        try:
            r = [float(iop[0]), float(iop[1]), float(iop[2])]
            c = [float(iop[3]), float(iop[4]), float(iop[5])]
            # Slice normal = r x c
            nx = abs(r[1] * c[2] - r[2] * c[1])
            ny = abs(r[2] * c[0] - r[0] * c[2])
            nz = abs(r[0] * c[1] - r[1] * c[0])
            mag = max(nx, ny, nz)
            if mag > 0.1:
                if nz >= nx and nz >= ny:
                    return "axial"
                if ny >= nx and ny >= nz:
                    return "coronal"
                return "sagittal"
        except Exception:
            pass

    if SAGITTAL_RE.search(series_desc or ""):
        return "sagittal"
    if CORONAL_RE.search(series_desc or ""):
        return "coronal"
    if AXIAL_RE.search(series_desc or ""):
        return "axial"
    return "axial" if mod in ("CT", "MR") else "single"


def _tag_str(ds: pydicom.Dataset, keyword: str) -> str:
    val = getattr(ds, keyword, None)
    if val is None:
        return ""
    if isinstance(val, (list, tuple, pydicom.multival.MultiValue)):
        return "\\".join(str(v) for v in val).strip()
    return str(val).strip()


def filter_diagnostic_dataset(ds: pydicom.Dataset, exclude_ultrasound: bool = True) -> tuple[bool, str]:
    """Mirror lib/dicomClinicalFilter.ts diagnostic checks on a header-only pydicom Dataset."""
    # Note: with stop_before_pixels=True, pydicom stops right before (7FE0,0010),
    # so we check Rows/Columns & BitsAllocated/Modality/SOPClass; full pixel presence
    # is verified via tag scan or file check.
    modality = _tag_str(ds, "Modality").upper()
    sop_class = _tag_str(ds, "SOPClassUID")
    series_desc = _tag_str(ds, "SeriesDescription")
    protocol = _tag_str(ds, "ProtocolName")
    comments = _tag_str(ds, "ImageComments")
    image_type = _tag_str(ds, "ImageType")
    burned_in = _tag_str(ds, "BurnedInAnnotation").upper()
    photometric = _tag_str(ds, "PhotometricInterpretation").upper()

    try:
        samples = int(getattr(ds, "SamplesPerPixel", 1) or 1)
    except Exception:
        samples = 1
    try:
        rows = int(getattr(ds, "Rows", 0) or 0)
        cols = int(getattr(ds, "Columns", 0) or 0)
    except Exception:
        rows, cols = 0, 0

    # Must look like an image object (Rows/Columns >= 32)
    if rows < 32 or cols < 32:
        return False, "no pixel geometry or too small"

    # Reject Ultrasound
    if exclude_ultrasound and (
        modality == "US" or sop_class.startswith(ULTRASOUND_SOP_PREFIXES)
    ):
        return False, "ultrasound excluded"

    # Reject excluded modalities
    if modality in EXCLUDED_MODALITIES:
        return False, f"non-diagnostic modality ({modality})"

    # Reject excluded SOP classes
    if sop_class and any(
        sop_class == pref or sop_class.startswith(pref)
        for pref in EXCLUDED_SOP_CLASS_PREFIXES
    ):
        return False, "excluded SOP class"

    # Reject explicit BurnedInAnnotation=YES
    if burned_in == "YES":
        return False, "BurnedInAnnotation=YES"

    # Reject color/RGB/non-monochrome
    if samples > 1 or (photometric and photometric not in ("MONOCHROME1", "MONOCHROME2")):
        return False, f"non-monochrome ({photometric or samples})"

    # Reject non-diagnostic descriptions/protocols/comments
    combined = f"{series_desc} {protocol} {comments}".strip()
    if combined and NON_DIAGNOSTIC_DESC_RE.search(combined):
        return False, f"non-diagnostic desc ({series_desc or protocol})"

    if image_type and NON_DIAGNOSTIC_IMAGE_TYPE_RE.search(image_type):
        return False, f"non-diagnostic image type ({image_type})"

    return True, "ok"


def _has_dicm_magic(buf: bytes) -> bool:
    return len(buf) >= 132 and buf[128:132] == b"DICM"


def _collect_loose_paths(dicoms_dir: Path) -> list[str]:
    """Recursively collect candidate DICOM file paths sorted like JS localeCompare."""
    out: list[str] = []

    def walk(d: Path) -> None:
        try:
            entries = sorted(os.scandir(d), key=lambda e: (e.name.lower(), e.name))
        except OSError:
            return
        for entry in entries:
            if entry.is_dir(follow_symlinks=False):
                walk(Path(entry.path))
            elif entry.is_file(follow_symlinks=False):
                if SKIP_EXT_RE.search(entry.name):
                    continue
                out.append(entry.path)

    walk(dicoms_dir)
    return out


def _inspect_loose_file(path: str, org_id: str) -> SliceSource | None:
    try:
        with open(path, "rb") as fp:
            head = fp.read(136)
            if not _has_dicm_magic(head):
                return None
            fp.seek(0)
            ds = pydicom.dcmread(fp, stop_before_pixels=True, force=False)
    except Exception:
        return None
    return _dataset_to_slice_source(ds, "file", path, None, org_id)


def _inspect_zip_bytes(
    entry_name: str, data: bytes, zip_path: str, org_id: str
) -> SliceSource | None:
    if not _has_dicm_magic(data):
        return None
    try:
        ds = pydicom.dcmread(io.BytesIO(data), stop_before_pixels=True, force=False)
    except Exception:
        return None
    return _dataset_to_slice_source(ds, "zip", entry_name, zip_path, org_id)


def _dataset_to_slice_source(
    ds: pydicom.Dataset,
    source_type: str,
    path_or_entry: str,
    zip_path: str | None,
    org_id: str,
) -> SliceSource | None:
    keep, _ = filter_diagnostic_dataset(ds, exclude_ultrasound=True)
    if not keep:
        return None
    raw_suid = _tag_str(ds, "SeriesInstanceUID") or "default"
    remapped_suid = remap_teaching_uid(raw_suid, org_id)
    mod = _tag_str(ds, "Modality").upper() or "OT"
    desc = _tag_str(ds, "SeriesDescription")
    plane = infer_plane(ds, mod, desc)

    inst_raw = getattr(ds, "InstanceNumber", None)
    has_inst = False
    inst_num = 0.0
    if inst_raw is not None and str(inst_raw).strip() != "":
        try:
            inst_num = float(str(inst_raw).strip())
            has_inst = True
        except Exception:
            inst_num = 0.0

    slice_loc: float | None = None
    loc_raw = getattr(ds, "SliceLocation", None)
    if loc_raw is not None and str(loc_raw).strip() != "":
        try:
            slice_loc = float(str(loc_raw).strip())
        except Exception:
            slice_loc = None
    if slice_loc is None:
        ipp = getattr(ds, "ImagePositionPatient", None)
        if ipp is not None and len(ipp) == 3:
            try:
                if plane == "axial":
                    slice_loc = float(ipp[2])
                elif plane == "coronal":
                    slice_loc = float(ipp[1])
                else:
                    slice_loc = float(ipp[0])
            except Exception:
                slice_loc = None

    rows = int(getattr(ds, "Rows", 0) or 0)
    cols = int(getattr(ds, "Columns", 0) or 0)

    return SliceSource(
        source_type=source_type,
        path_or_entry=path_or_entry,
        zip_path=zip_path,
        raw_series_uid=raw_suid,
        remapped_series_uid=remapped_suid,
        modality=mod,
        series_desc=desc,
        plane=plane,
        inst_num=inst_num,
        slice_loc=slice_loc,
        has_inst_num=has_inst,
        rows=rows,
        cols=cols,
    )


def discover_case_series(
    case_dir: Path,
    case_modality: str,
    uploaded_series_uids: set[str],
    uploaded_slices: int,
    org_id: str = DEFAULT_ORG_ID,
) -> dict[str, list[SliceSource]]:
    """
    Scan diagnostic DICOM series in `case_dir` (loose `dicoms/` or `dicoms.zip`).
    Uses fast pre-subsampling + parallel I/O for loose Google Drive folders,
    and widens automatically if the uploaded series needs more slices.
    """
    dicoms_dir = case_dir / "dicoms"
    zip_path = case_dir / "dicoms.zip"
    is_xray = case_modality.upper() in ("CR", "DX")

    by_series: dict[str, list[SliceSource]] = {}

    def add_sources(sources: list[SliceSource | None]) -> None:
        for s in sources:
            if s is None:
                continue
            by_series.setdefault(s.remapped_series_uid, []).append(s)

    def uploaded_max_count() -> int:
        if not uploaded_series_uids:
            return max((len(v) for v in by_series.values()), default=0)
        return max((len(by_series.get(u, [])) for u in uploaded_series_uids), default=0)

    if dicoms_dir.is_dir():
        paths = _collect_loose_paths(dicoms_dir)
        # First pass: match bulk-upload-gcp.ts candidate count (or slightly richer for multi-plane)
        first_limit = 12 if is_xray else max(48, int(math.ceil(max(uploaded_slices, 20) * 2.4)))
        chosen = sample_evenly(paths, first_limit)
        seen_paths = set(chosen)
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(lambda p: _inspect_loose_file(p, org_id), chosen))
        add_sources(results)

        # Widen if uploaded series wasn't found or has fewer slices than uploaded_slices
        if (
            not is_xray
            and len(paths) > len(seen_paths)
            and (
                (uploaded_series_uids and not any(u in by_series for u in uploaded_series_uids))
                or (uploaded_slices > 0 and uploaded_max_count() < uploaded_slices)
            )
        ):
            extra_limit = min(len(paths), 120)
            extra_candidates = [p for p in sample_evenly(paths, extra_limit) if p not in seen_paths]
            if extra_candidates:
                with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
                    extra_results = list(
                        pool.map(lambda p: _inspect_loose_file(p, org_id), extra_candidates)
                    )
                add_sources(extra_results)

    elif zip_path.is_file():
        with zipfile.ZipFile(zip_path, "r") as zf:
            entries = [
                info.filename
                for info in zf.infolist()
                if not info.is_dir() and not SKIP_EXT_RE.search(info.filename)
            ]
            # Local zip reads are very fast (~0.1-0.4s for 160 entries)
            first_limit = 16 if is_xray else min(len(entries), 160)
            chosen = sample_evenly(entries, first_limit)
            seen_entries = set(chosen)
            results: list[SliceSource | None] = []
            for name in chosen:
                try:
                    data = zf.read(name)
                except Exception:
                    continue
                results.append(_inspect_zip_bytes(name, data, str(zip_path), org_id))
            add_sources(results)

            if (
                len(entries) > len(seen_entries)
                and (
                    (uploaded_series_uids and not any(u in by_series for u in uploaded_series_uids))
                    or (uploaded_slices > 0 and uploaded_max_count() < uploaded_slices)
                )
            ):
                remaining = [n for n in entries if n not in seen_entries]
                for name in sample_evenly(remaining, 200):
                    try:
                        data = zf.read(name)
                    except Exception:
                        continue
                    s = _inspect_zip_bytes(name, data, str(zip_path), org_id)
                    if s is not None:
                        by_series.setdefault(s.remapped_series_uid, []).append(s)
    else:
        # Fallback: loose DICOMs directly in case_dir
        paths = _collect_loose_paths(case_dir)
        chosen = sample_evenly(paths, 12 if is_xray else 48)
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda p: _inspect_loose_file(p, org_id), chosen))
        add_sources(results)

    return by_series


# ---------------------------------------------------------------------------
# GCP Cloud Healthcare DICOMweb Fallback (QIDO-RS + WADO-RS)
# ---------------------------------------------------------------------------
_GCP_TOKEN_CACHE: dict[str, Any] = {"token": "", "at": 0.0}


def get_gcp_access_token(force_refresh: bool = False) -> str:
    """Obtain a GCP OAuth2 bearer token via GCP_ACCESS_TOKEN env or gcloud CLI."""
    env_tok = os.environ.get("GCP_ACCESS_TOKEN", "").strip()
    if env_tok and not force_refresh:
        return env_tok
    now = time.time()
    if (
        not force_refresh
        and _GCP_TOKEN_CACHE["token"]
        and (now - float(_GCP_TOKEN_CACHE["at"])) < 20 * 60
    ):
        return str(_GCP_TOKEN_CACHE["token"])

    gcloud_bin = shutil.which("gcloud.cmd") or shutil.which("gcloud") or "gcloud"
    try:
        if os.name == "nt":
            out = subprocess.check_output(
                "gcloud auth print-access-token",
                shell=True,
                text=True,
                stderr=subprocess.PIPE,
                timeout=30,
            )
        else:
            out = subprocess.check_output(
                [gcloud_bin, "auth", "print-access-token"],
                text=True,
                stderr=subprocess.PIPE,
                timeout=30,
            )
    except Exception as exc:
        raise RuntimeError(f"Failed to acquire GCP access token via gcloud: {exc}") from exc

    tok = out.strip()
    if not tok:
        raise RuntimeError("Empty access token returned by gcloud auth print-access-token.")
    _GCP_TOKEN_CACHE["token"] = tok
    _GCP_TOKEN_CACHE["at"] = now
    return tok


def _gcp_http_get(url: str, accept: str, timeout: int = 60) -> tuple[str, bytes]:
    """Authenticated GET against GCP Cloud Healthcare DICOMweb with retries."""
    last_err: Exception | None = None
    for attempt in range(3):
        tok = get_gcp_access_token(force_refresh=(attempt > 0))
        req = urllib.request.Request(
            url,
            headers={
                "Authorization": f"Bearer {tok}",
                "Accept": accept,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                ct = resp.headers.get("Content-Type", "")
                return ct, resp.read()
        except urllib.error.HTTPError as exc:
            last_err = exc
            if exc.code == 401:
                _GCP_TOKEN_CACHE["token"] = ""
                time.sleep(0.5)
                continue
            if exc.code in (429, 500, 502, 503, 504):
                time.sleep(1.0 * (attempt + 1))
                continue
            raise
        except Exception as exc:
            last_err = exc
            time.sleep(1.0 * (attempt + 1))
    assert last_err is not None
    raise last_err


def _parse_multipart_dicom(content_type: str, body: bytes) -> list[bytes]:
    """Extract DICOM Part-10 binary parts from a WADO-RS response."""
    ct_lower = (content_type or "").lower()
    if "multipart/" not in ct_lower:
        return [body] if _has_dicm_magic(body) else []

    # Fast boundary split first (avoids email parser overhead on multi-MB stacks)
    m = re.search(r'boundary=(?:"([^"]+)"|([^;\s]+))', content_type, re.IGNORECASE)
    if m:
        boundary_str = (m.group(1) or m.group(2) or "").strip()
        if boundary_str:
            delim = b"--" + boundary_str.encode("latin1")
            chunks = body.split(delim)
            parts: list[bytes] = []
            for chunk in chunks[1:]:
                if chunk.startswith(b"--"):
                    break
                # Strip leading CRLF / LF
                if chunk.startswith(b"\r\n"):
                    chunk = chunk[2:]
                elif chunk.startswith(b"\n"):
                    chunk = chunk[1:]
                sep_idx = chunk.find(b"\r\n\r\n")
                sep_len = 4
                if sep_idx < 0:
                    sep_idx = chunk.find(b"\n\n")
                    sep_len = 2
                if sep_idx < 0:
                    continue
                payload = chunk[sep_idx + sep_len :]
                if payload.endswith(b"\r\n"):
                    payload = payload[:-2]
                elif payload.endswith(b"\n"):
                    payload = payload[:-1]
                if _has_dicm_magic(payload):
                    parts.append(payload)
            if parts:
                return parts

    # Fallback: stdlib MIME parser
    msg = email.message_from_bytes(f"Content-Type: {content_type}\r\n\r\n".encode("latin1") + body)
    out: list[bytes] = []
    for part in msg.walk():
        if part.is_multipart():
            continue
        payload = part.get_payload(decode=True)
        if payload and _has_dicm_magic(payload):
            out.append(payload)
    return out


def _qido_val(item: dict[str, Any], tag: str) -> str:
    el = item.get(tag)
    if not isinstance(el, dict):
        return ""
    vals = el.get("Value")
    if not vals:
        return ""
    v0 = vals[0]
    if isinstance(v0, dict):
        return str(v0.get("Alphabetic") or "").strip()
    return str(v0).strip()


def _dataset_to_gcp_slice_source(
    ds: pydicom.Dataset,
    series_uid: str,
    sop_uid: str,
) -> SliceSource | None:
    keep, _ = filter_diagnostic_dataset(ds, exclude_ultrasound=True)
    if not keep:
        return None
    suid = _tag_str(ds, "SeriesInstanceUID") or series_uid
    mod = _tag_str(ds, "Modality").upper() or "OT"
    desc = _tag_str(ds, "SeriesDescription")
    plane = infer_plane(ds, mod, desc)

    inst_raw = getattr(ds, "InstanceNumber", None)
    has_inst = False
    inst_num = 0.0
    if inst_raw is not None and str(inst_raw).strip() != "":
        try:
            inst_num = float(str(inst_raw).strip())
            has_inst = True
        except Exception:
            inst_num = 0.0

    slice_loc: float | None = None
    loc_raw = getattr(ds, "SliceLocation", None)
    if loc_raw is not None and str(loc_raw).strip() != "":
        try:
            slice_loc = float(str(loc_raw).strip())
        except Exception:
            slice_loc = None
    if slice_loc is None:
        ipp = getattr(ds, "ImagePositionPatient", None)
        if ipp is not None and len(ipp) == 3:
            try:
                if plane == "axial":
                    slice_loc = float(ipp[2])
                elif plane == "coronal":
                    slice_loc = float(ipp[1])
                else:
                    slice_loc = float(ipp[0])
            except Exception:
                slice_loc = None

    rows = int(getattr(ds, "Rows", 0) or 0)
    cols = int(getattr(ds, "Columns", 0) or 0)

    return SliceSource(
        source_type="memory",
        path_or_entry=f"gcp://{suid}/{sop_uid}",
        zip_path=None,
        raw_series_uid=suid,
        remapped_series_uid=suid,  # Already de-identified in GCP Cloud Healthcare!
        modality=mod,
        series_desc=desc,
        plane=plane,
        inst_num=inst_num,
        slice_loc=slice_loc,
        has_inst_num=has_inst,
        rows=rows,
        cols=cols,
        dataset=ds,
    )


def discover_gcp_series(
    dicom_store: str,
    study_uid: str,
    uploaded_series_uids: set[str],
    uploaded_slices: int,
    case_modality: str,
) -> dict[str, list[SliceSource]]:
    """
    Fetch already de-identified DICOM series & instances from GCP Cloud Healthcare
    via QIDO-RS + WADO-RS (zero temp files on C:).
    """
    store = dicom_store.rstrip("/")
    is_xray = case_modality.upper() in ("CR", "DX")

    # 1. List series via QIDO-RS (fallback to checkpoint seriesInstanceUIDs)
    series_uids: list[str] = []
    try:
        _, body = _gcp_http_get(
            f"{store}/studies/{study_uid}/series",
            accept="application/dicom+json",
            timeout=30,
        )
        series_items = json.loads(body.decode("utf-8")) if body else []
        for item in series_items:
            suid = _qido_val(item, "0020000E")
            mod = _qido_val(item, "00080060").upper()
            if not suid:
                continue
            if mod in EXCLUDED_MODALITIES or mod == "US":
                continue
            series_uids.append(suid)
    except Exception:
        series_uids = []

    if not series_uids:
        series_uids = list(uploaded_series_uids)
    else:
        # Ensure any checkpoint-recorded uploaded series are also included
        for suid in uploaded_series_uids:
            if suid and suid not in series_uids:
                series_uids.append(suid)

    # Prioritize uploaded series first
    series_uids.sort(key=lambda u: 0 if u in uploaded_series_uids else 1)

    by_series: dict[str, list[SliceSource]] = {}

    def fetch_one_series(suid: str) -> list[SliceSource]:
        # List instances via QIDO-RS to inspect count & SOPInstanceUIDs
        inst_items: list[dict[str, Any]] = []
        try:
            _, ibody = _gcp_http_get(
                f"{store}/studies/{study_uid}/series/{suid}/instances",
                accept="application/dicom+json",
                timeout=30,
            )
            inst_items = json.loads(ibody.decode("utf-8")) if ibody else []
        except Exception:
            inst_items = []

        target_limit = 6 if is_xray else max(20, uploaded_slices if uploaded_slices > 0 else 20)
        raw_parts: list[tuple[str, bytes]] = []

        if 0 < len(inst_items) <= max(24, target_limit):
            # Fast path: 1 WADO-RS multipart request retrieves the entire series!
            ct, sbody = _gcp_http_get(
                f"{store}/studies/{study_uid}/series/{suid}",
                accept='multipart/related; type="application/dicom"; transfer-syntax=*',
                timeout=90,
            )
            for idx, part in enumerate(_parse_multipart_dicom(ct, sbody)):
                raw_parts.append((f"part_{idx}", part))
        elif len(inst_items) > max(24, target_limit):
            # Large series in GCP: sort by InstanceNumber from QIDO, subsample evenly,
            # and fetch only needed instances in parallel via WADO-RS!
            def _inst_key(it: dict[str, Any]) -> tuple[float, str]:
                s_num = _qido_val(it, "00200013")
                try:
                    n = float(s_num) if s_num else 1e9
                except Exception:
                    n = 1e9
                return (n, _qido_val(it, "00080018"))

            inst_items.sort(key=_inst_key)
            chosen_insts = sample_evenly(inst_items, target_limit)

            def fetch_inst(it: dict[str, Any]) -> tuple[str, bytes] | None:
                sop = _qido_val(it, "00080018")
                if not sop:
                    return None
                ct_i, body_i = _gcp_http_get(
                    f"{store}/studies/{study_uid}/series/{suid}/instances/{sop}",
                    accept='multipart/related; type="application/dicom"; transfer-syntax=*',
                    timeout=45,
                )
                parts_i = _parse_multipart_dicom(ct_i, body_i)
                return (sop, parts_i[0]) if parts_i else None

            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ipool:
                for res in ipool.map(fetch_inst, chosen_insts):
                    if res is not None:
                        raw_parts.append(res)
        else:
            # QIDO instances empty/failed -> try direct WADO-RS series fetch
            ct, sbody = _gcp_http_get(
                f"{store}/studies/{study_uid}/series/{suid}",
                accept='multipart/related; type="application/dicom"; transfer-syntax=*',
                timeout=90,
            )
            for idx, part in enumerate(_parse_multipart_dicom(ct, sbody)):
                raw_parts.append((f"part_{idx}", part))

        sources: list[SliceSource] = []
        for fallback_id, dcm_bytes in raw_parts:
            try:
                ds = pydicom.dcmread(io.BytesIO(dcm_bytes), force=False)
            except Exception:
                continue
            sop = _tag_str(ds, "SOPInstanceUID") or fallback_id
            src = _dataset_to_gcp_slice_source(ds, suid, sop)
            if src is not None:
                sources.append(src)
        return sources

    # Fetch up to 6 series concurrently (all uploaded series + any extra planes in GCP)
    to_fetch = series_uids[:6]
    if len(to_fetch) == 1:
        srcs = fetch_one_series(to_fetch[0])
        if srcs:
            by_series[srcs[0].remapped_series_uid] = srcs
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(to_fetch))) as spool:
            for srcs in spool.map(fetch_one_series, to_fetch):
                if srcs:
                    by_series.setdefault(srcs[0].remapped_series_uid, []).extend(srcs)

    return by_series


def select_plane_series(
    by_series: dict[str, list[SliceSource]],
    uploaded_series_uids: set[str],
    uploaded_slices: int,
    case_modality: str,
    max_planes: int = 3,
    uploaded_only: bool = False,
    trust_actual_count: bool = False,
) -> list[dict[str, Any]]:
    """
    Rank series by plane (`axial`, `coronal`, `sagittal`, or `frontal`/`lateral` for XR).
    Always puts the GCP-uploaded series first as the primary plane, then includes
    up to `max_planes` orthogonal planes when available.
    """
    is_xray = case_modality.upper() in ("CR", "DX")

    def score_series(suid: str, items: list[SliceSource]) -> float:
        desc = items[0].series_desc if items else ""
        score = float(len(items))
        if suid in uploaded_series_uids:
            score += 100000.0
        if SCOUT_RE.search(desc):
            score -= 5000.0
        if AXIAL_RE.search(desc):
            score += 200.0
        # Slight preference for standard diagnostic T2/T1/STIR over localizers/MPR MIPs
        dl = desc.lower()
        if any(k in dl for k in ("mip", "minip", "3d", "vibe_sub", "adc", "trace")):
            score -= 5.0
        return score

    # Group best candidate series per plane
    by_plane: dict[str, list[tuple[float, str, list[SliceSource]]]] = {}
    for suid, items in by_series.items():
        if not items:
            continue
        is_up = suid in uploaded_series_uids
        if uploaded_only and uploaded_series_uids and not is_up:
            continue
        # Skip obvious localizers unless explicitly uploaded
        if not is_up and SCOUT_RE.search(items[0].series_desc):
            continue
        plane = items[0].plane
        by_plane.setdefault(plane, []).append((score_series(suid, items), suid, items))

    best_per_plane: list[tuple[bool, float, str, str, list[SliceSource]]] = []
    for plane, candidates in by_plane.items():
        candidates.sort(key=lambda t: t[0], reverse=True)
        top_score, top_suid, top_items = candidates[0]
        is_up = top_suid in uploaded_series_uids
        # For CT/MR, skip stray 1-slice non-uploaded series
        if not is_xray and not is_up and len(top_items) < 2:
            continue
        best_per_plane.append((is_up, top_score, plane, top_suid, top_items))

    # Order: uploaded plane(s) first, then axial -> coronal -> sagittal -> other
    plane_order = {"axial": 0, "coronal": 1, "sagittal": 2, "frontal": 0, "lateral": 1}
    best_per_plane.sort(
        key=lambda t: (
            0 if t[0] else 1,
            plane_order.get(t[2], 9),
            -t[1],
        )
    )

    selected = best_per_plane[: max(1, max_planes)]
    out: list[dict[str, Any]] = []

    for idx, (is_up, _sc, plane, suid, items) in enumerate(selected):
        # Sort by InstanceNumber, tie-breaking by SliceLocation (matching bulk-upload-gcp.ts)
        sorted_items = sorted(
            items,
            key=lambda s: (
                s.inst_num if s.has_inst_num else 1e9,
                s.slice_loc if s.slice_loc is not None else 1e9,
                s.path_or_entry,
            ),
        )
        # Deduplicate exact same file path
        deduped: list[SliceSource] = []
        seen_keys: set[str] = set()
        for s in sorted_items:
            if s.path_or_entry not in seen_keys:
                seen_keys.add(s.path_or_entry)
                deduped.append(s)

        if trust_actual_count:
            # GCP Cloud Healthcare already stores the exact uploaded slices; never truncate
            # to a stale checkpoint uploadedSlices count (only cap at 20 for CT/MR, 6 for XR).
            target = 6 if is_xray else 20
        elif is_up and uploaded_slices > 0:
            target = min(uploaded_slices, 20)
        elif idx == 0 and not uploaded_series_uids and uploaded_slices > 0:
            target = min(uploaded_slices, 20)
        else:
            target = 6 if is_xray else 20

        subsampled = sample_evenly(deduped, target)
        out.append(
            {
                "plane": plane,
                "seriesInstanceUID": suid,
                "uploaded": is_up,
                "seriesDescription": subsampled[0].series_desc if subsampled else "",
                "modality": subsampled[0].modality if subsampled else case_modality,
                "slices": subsampled,
            }
        )

    return out


# ---------------------------------------------------------------------------
# Clinical Windowing & Pixel Decoding
# ---------------------------------------------------------------------------
def select_clinical_windows(
    modality: str,
    system: str,
    diagnosis: str,
    study_desc: str,
    series_desc: str,
) -> tuple[WindowSpec, WindowSpec | None]:
    """
    Choose the optimal clinical primary window (and optional secondary window
    for dual-window CT Chest or CT Neuro).
    """
    mod = (modality or "").upper()
    if mod in ("CR", "DX"):
        return WindowSpec("X-Ray Contrast", None, None), None
    if mod == "MR":
        return WindowSpec("MR Contrast", None, None), None
    if mod != "CT":
        return WindowSpec("Auto Contrast", None, None), None

    sys_l = (system or "").lower()
    text = f"{system} {diagnosis} {study_desc} {series_desc}".lower()
    sdesc_l = (series_desc or "").lower()

    # Explicit bone kernel series
    if re.search(r"\b(?:bone|osseous|spine|c-?spine|t-?spine|l-?spine)\b", sdesc_l):
        if "neuro" in sys_l or "head" in sys_l or "brain" in text:
            return WindowSpec("Bone", 2500.0, 500.0), None
        return WindowSpec("Bone", 2000.0, 400.0), None

    # CTA / Vascular Angiography
    if (
        re.search(r"\b(?:cta|ct\s*angio|angiogram|angiograph|aortic\s+dissection|pulmonary\s+embol)\b", text)
        or ("vascular" in sys_l and re.search(r"\b(?:aneurysm|dissection|embol|thromb|stent|filter|occlusion|stenosis)\b", text))
    ):
        secondary = (
            WindowSpec("Lung", *CT_WINDOWS["Lung"])
            if re.search(r"\b(?:pulmonary\s+embol|chest|lung|thorax)\b", text)
            else None
        )
        return WindowSpec("Angio", *CT_WINDOWS["Angio"]), secondary

    # CT Chest / Lung
    if "chest" in sys_l or re.search(
        r"\b(?:lung|pneumothorax|pneumonia|pleural|emphysema|pulmonary|et\s*tube|airway|bronch|interstitial)\b",
        text,
    ):
        return WindowSpec("Lung", *CT_WINDOWS["Lung"]), WindowSpec("Soft Tissue", *CT_WINDOWS["Soft Tissue"])

    # CT Spine / MSK
    if "msk" in sys_l or re.search(
        r"\b(?:spine|vertebr|fracture|dish|opll|ankylosing|spondyl|femur|femoral|hip|pelvic\s+fracture|orthopedic|joint|osseous|bone)\b",
        text,
    ):
        return WindowSpec("Bone", *CT_WINDOWS["Bone"]), None

    # CT Neuro (Brain)
    if "neuro" in sys_l or re.search(
        r"\b(?:brain|intracranial|subarachnoid|subdural|epidural|hemorrhage|stroke|infarct|ventricul|vp\s*shunt|hydrocephalus|glioma|meningioma|skull)\b",
        text,
    ):
        return WindowSpec("Brain", *CT_WINDOWS["Brain"]), WindowSpec("Bone", *CT_WINDOWS["BoneNeuro"])

    # CT Abdomen / Pelvis / GU
    if any(k in sys_l for k in ("abdom", "gu", "pelv", "gi")) or re.search(
        r"\b(?:abdom|pelv|liver|hepat|renal|kidney|pancrea|spleen|bowel|appendic|periton|gallbladder|cholecyst|bladder|retroperiton|ng\s*tube|enteric\s*tube)\b",
        text,
    ):
        return WindowSpec("Abdomen", *CT_WINDOWS["Abdomen"]), None

    # Default CT Soft Tissue
    return WindowSpec("Soft Tissue", *CT_WINDOWS["Soft Tissue"]), None


def load_dicom_dataset(src: SliceSource, zip_cache: dict[str, zipfile.ZipFile]) -> pydicom.Dataset:
    if src.source_type == "memory" and src.dataset is not None:
        return src.dataset
    if src.source_type == "file":
        return pydicom.dcmread(src.path_or_entry, force=False)
    assert src.zip_path is not None
    zf = zip_cache.get(src.zip_path)
    if zf is None:
        zf = zipfile.ZipFile(src.zip_path, "r")
        zip_cache[src.zip_path] = zf
    data = zf.read(src.path_or_entry)
    return pydicom.dcmread(io.BytesIO(data), force=False)


def _extract_2d_pixels(ds: pydicom.Dataset) -> np.ndarray:
    arr = ds.pixel_array
    if arr.ndim == 3:
        # Multi-frame grayscale: take middle frame
        arr = arr[arr.shape[0] // 2]
    elif arr.ndim > 3:
        arr = arr[0]
        while arr.ndim > 2:
            arr = arr[0]
    arr = arr.astype(np.float32, copy=False)

    slope = getattr(ds, "RescaleSlope", None)
    intercept = getattr(ds, "RescaleIntercept", None)
    try:
        s_val = float(slope) if slope is not None else 1.0
    except Exception:
        s_val = 1.0
    try:
        i_val = float(intercept) if intercept is not None else 0.0
    except Exception:
        i_val = 0.0
    if s_val != 1.0 or i_val != 0.0:
        arr = arr * s_val + i_val
    return arr


def _percentile_stretch(arr: np.ndarray, invert: bool = False) -> np.ndarray:
    """2nd-98th percentile contrast stretch with collimator-aware fallback."""
    flat = arr.ravel()
    if flat.size == 0:
        return np.zeros((64, 64), dtype=np.uint8)

    lo_all, hi_all = np.percentile(flat, [2.0, 98.0])
    # If >45% of pixels sit at exact min or max (MRI black background or X-Ray collimator),
    # compute percentiles on interior pixels for crisper tissue contrast.
    vmin = float(flat.min())
    vmax = float(flat.max())
    eps = max(1e-5, (vmax - vmin) * 1e-4)
    interior = flat[(flat > vmin + eps) & (flat < vmax - eps)]
    if interior.size >= flat.size * 0.15 and interior.size < flat.size * 0.65:
        lo, hi = np.percentile(interior, [2.0, 98.0])
        if hi <= lo:
            lo, hi = lo_all, hi_all
    else:
        lo, hi = lo_all, hi_all

    if hi <= lo:
        lo, hi = vmin, vmax
    if hi <= lo:
        return np.zeros(arr.shape, dtype=np.uint8)

    norm = np.clip((arr - lo) / (hi - lo), 0.0, 1.0)
    if invert:
        norm = 1.0 - norm
    return (norm * 255.0 + 0.5).astype(np.uint8)


def apply_window_to_uint8(ds: pydicom.Dataset, window: WindowSpec) -> np.ndarray:
    """Decode DICOM pixel array and map to crisp 8-bit grayscale using clinical windowing."""
    photo = _tag_str(ds, "PhotometricInterpretation").upper()
    invert = photo == "MONOCHROME1"
    mod = _tag_str(ds, "Modality").upper()

    if window.ww is not None and window.wc is not None and window.ww > 0:
        arr = _extract_2d_pixels(ds)
        lo = window.wc - window.ww / 2.0
        hi = window.wc + window.ww / 2.0
        norm = np.clip((arr - lo) / (hi - lo), 0.0, 1.0)
        if invert:
            norm = 1.0 - norm
        u8 = (norm * 255.0 + 0.5).astype(np.uint8)

        # Defensive check: if CT pixel values weren't calibrated in HU and window clipped flat,
        # gracefully fall back to DICOM WindowCenter/WindowWidth or P2-P98 stretch.
        p01, p99 = np.percentile(u8, [1.0, 99.0])
        if (p99 - p01) < 12.0:
            dicom_wc = getattr(ds, "WindowCenter", None)
            dicom_ww = getattr(ds, "WindowWidth", None)
            if dicom_wc is not None and dicom_ww is not None:
                try:
                    wc_val = float(dicom_wc[0] if isinstance(dicom_wc, (list, pydicom.multival.MultiValue)) else dicom_wc)
                    ww_val = float(dicom_ww[0] if isinstance(dicom_ww, (list, pydicom.multival.MultiValue)) else dicom_ww)
                    if ww_val > 0:
                        lo2 = wc_val - ww_val / 2.0
                        hi2 = wc_val + ww_val / 2.0
                        norm2 = np.clip((arr - lo2) / (hi2 - lo2), 0.0, 1.0)
                        if invert:
                            norm2 = 1.0 - norm2
                        u8_2 = (norm2 * 255.0 + 0.5).astype(np.uint8)
                        p01_2, p99_2 = np.percentile(u8_2, [1.0, 99.0])
                        if (p99_2 - p01_2) >= 12.0:
                            return u8_2
                except Exception:
                    pass
            return _percentile_stretch(arr, invert=invert)
        return u8

    # For CR/DX radiographs, apply scanner VOI LUT / radiographic window curve first if present
    if mod in ("CR", "DX"):
        try:
            raw = ds.pixel_array
            if raw.ndim == 3:
                raw = raw[raw.shape[0] // 2]
            elif raw.ndim > 3:
                while raw.ndim > 2:
                    raw = raw[0]
            voi = apply_voi_lut(raw, ds).astype(np.float32, copy=False)
            p01, p99 = np.percentile(voi, [1.0, 99.0])
            if (p99 - p01) > 1e-3:
                return _percentile_stretch(voi, invert=invert)
        except Exception:
            pass

    arr = _extract_2d_pixels(ds)
    return _percentile_stretch(arr, invert=invert)


# ---------------------------------------------------------------------------
# Zero-PHI Overlay Drawing (Coordinate Grid & Contact Sheets)
# ---------------------------------------------------------------------------
_FONT_CACHE: dict[int, ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}


def get_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    if size in _FONT_CACHE:
        return _FONT_CACHE[size]
    candidates = [
        "C:/Windows/Fonts/consolab.ttf",
        "C:/Windows/Fonts/arialbd.ttf",
        "C:/Windows/Fonts/segoeui.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ]
    for path in candidates:
        if os.path.exists(path):
            try:
                font = ImageFont.truetype(path, size=size)
                _FONT_CACHE[size] = font
                return font
            except Exception:
                pass
    font = ImageFont.load_default()
    _FONT_CACHE[size] = font
    return font


def _draw_pill_text(
    draw: ImageDraw.ImageDraw,
    xy: tuple[int, int],
    text: str,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    fg: tuple[int, int, int, int] = (0, 245, 255, 245),
    bg: tuple[int, int, int, int] = (8, 12, 18, 195),
    pad_x: int = 4,
    pad_y: int = 2,
    anchor: str = "lt",
) -> None:
    bbox = draw.textbbox((0, 0), text, font=font)
    tw = bbox[2] - bbox[0]
    th = bbox[3] - bbox[1]
    x, y = xy
    if "r" in anchor:
        x -= tw + pad_x * 2
    elif "m" in anchor:
        x -= (tw + pad_x * 2) // 2
    if "b" in anchor:
        y -= th + pad_y * 2
    elif "c" in anchor:
        y -= (th + pad_y * 2) // 2

    x0, y0 = x, y
    x1, y1 = x + tw + pad_x * 2, y + th + pad_y * 2
    draw.rounded_rectangle([x0, y0, x1, y1], radius=3, fill=bg)
    draw.text((x0 + pad_x - bbox[0], y0 + pad_y - bbox[1]), text, font=font, fill=fg)


def _plane_short(plane: str) -> str:
    return {
        "axial": "AX",
        "coronal": "COR",
        "sagittal": "SAG",
        "frontal": "XR",
        "lateral": "LAT",
    }.get(plane.lower(), plane.upper()[:3])


def render_gridded_keyframe(
    gray_u8: np.ndarray,
    target_size: int,
    mode: str,  # "xray_width" (1024px wide) or "key_max" (512px max side)
    slice_index: int,
    plane: str,
    window: WindowSpec,
    out_path: Path,
) -> None:
    """
    Render a single crisp zero-PHI PNG with subtle cyan 0.2/0.4/0.6/0.8 grid
    labeled along the outer border ONLY so normalized coords match DICOM 1:1.
    """
    base = Image.fromarray(gray_u8, mode="L")
    orig_w, orig_h = base.size

    if mode == "xray_width":
        new_w = target_size
        new_h = max(64, int(round(orig_h * (target_size / max(1, orig_w)))))
    else:
        scale = target_size / max(1, orig_w, orig_h)
        new_w = max(64, int(round(orig_w * scale)))
        new_h = max(64, int(round(orig_h * scale)))

    resized = base.resize((new_w, new_h), Image.Resampling.LANCZOS).convert("RGBA")
    overlay = Image.new("RGBA", (new_w, new_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    grid_color = (0, 229, 255, 105)
    label_font = get_font(15 if new_w >= 800 else 12)
    badge_font = get_font(16 if new_w >= 800 else 13)

    for frac in (0.2, 0.4, 0.6, 0.8):
        gx = int(round(frac * new_w))
        gy = int(round(frac * new_h))
        # Subtle thin 1px cyan lines
        draw.line([(gx, 0), (gx, new_h - 1)], fill=grid_color, width=1)
        draw.line([(0, gy), (new_w - 1, gy)], fill=grid_color, width=1)
        # Labels along the outer border ONLY (top for X, left for Y)
        lbl = f"{frac:.1f}"
        _draw_pill_text(draw, (gx, 4), lbl, label_font, anchor="mt", pad_x=3, pad_y=1)
        _draw_pill_text(draw, (4, gy), lbl, label_font, anchor="lc", pad_x=3, pad_y=1)

    # Compact zero-PHI bottom-right badge: Plane + 0-based SliceIndex + Window preset
    # Placed at bottom-right so all 0.2/0.4/0.6/0.8 top & left grid labels stay 100% unobstructed.
    win_tag = (
        f"{window.name} {int(window.ww)}/{int(window.wc)}"
        if window.ww is not None and window.wc is not None
        else window.name
    )
    badge = f"{_plane_short(plane)} S{slice_index} | {win_tag}"
    _draw_pill_text(
        draw,
        (new_w - 6, new_h - 6),
        badge,
        badge_font,
        fg=(255, 240, 140, 245),
        bg=(8, 12, 18, 215),
        pad_x=6,
        pad_y=3,
        anchor="rb",
    )

    final = Image.alpha_composite(resized, overlay).convert("RGB")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    # Save fresh pixel-only PNG (zero EXIF/text metadata chunks)
    final.save(out_path, format="PNG", optimize=True)


def render_contact_sheet(
    slice_images: list[tuple[int, np.ndarray]],
    plane: str,
    window: WindowSpec,
    total_slices: int,
    out_path: Path,
    tile_size: int = 384,
) -> None:
    """
    Render a labeled multi-slice contact sheet (up to 12 tiles at 384x384 each)
    with exact 0-based `S<idx>` labels and subtle 0.25/0.50/0.75 tick marks.
    """
    k = len(slice_images)
    if k == 0:
        return
    if k <= 3:
        cols = k
    elif k == 4:
        cols = 2
    elif k <= 6:
        cols = 3
    else:
        cols = 4
    rows = int(math.ceil(k / cols))

    header_h = 30
    gap = 2
    sheet_w = cols * tile_size + (cols - 1) * gap
    sheet_h = header_h + rows * tile_size + (rows - 1) * gap

    sheet = Image.new("RGB", (sheet_w, sheet_h), (16, 20, 26))
    sdraw = ImageDraw.Draw(sheet)

    # Zero-PHI header strip describing plane, window, and 0-based slice range
    win_tag = (
        f"{window.name} ({int(window.ww)}/{int(window.wc)})"
        if window.ww is not None and window.wc is not None
        else window.name
    )
    header_text = f"{plane.upper()}  |  {win_tag}  |  {total_slices} slices (0-based S0..S{total_slices - 1})"
    hfont = get_font(15)
    sdraw.text((10, 6), header_text, font=hfont, fill=(140, 235, 255))

    tile_font = get_font(15)
    tick_color = (0, 229, 255, 175)
    faint_line = (0, 229, 255, 42)
    pshort = _plane_short(plane)

    for idx, (slice_idx, gray_u8) in enumerate(slice_images):
        r = idx // cols
        c = idx % cols
        ox = c * (tile_size + gap)
        oy = header_h + r * (tile_size + gap)

        tile_bg = Image.new("RGBA", (tile_size, tile_size), (0, 0, 0, 255))
        src_img = Image.fromarray(gray_u8, mode="L")
        sw, sh = src_img.size
        scale = min(tile_size / max(1, sw), tile_size / max(1, sh))
        rw = max(1, int(round(sw * scale)))
        rh = max(1, int(round(sh * scale)))
        resized = src_img.resize((rw, rh), Image.Resampling.LANCZOS).convert("RGBA")
        px = (tile_size - rw) // 2
        py = (tile_size - rh) // 2
        tile_bg.paste(resized, (px, py))

        ov = Image.new("RGBA", (tile_size, tile_size), (0, 0, 0, 0))
        tdraw = ImageDraw.Draw(ov)

        # Subtle 0.25 / 0.50 / 0.75 tick marks aligned to actual slice bounds
        for frac in (0.25, 0.50, 0.75):
            tx = px + int(round(frac * rw))
            ty = py + int(round(frac * rh))
            # Ultra-faint guide line + crisp outer edge ticks
            tdraw.line([(tx, py), (tx, py + rh - 1)], fill=faint_line, width=1)
            tdraw.line([(px, ty), (px + rw - 1, ty)], fill=faint_line, width=1)
            tdraw.line([(tx, py), (tx, py + 9)], fill=tick_color, width=2)
            tdraw.line([(tx, py + rh - 10), (tx, py + rh - 1)], fill=tick_color, width=2)
            tdraw.line([(px, ty), (px + 9, ty)], fill=tick_color, width=2)
            tdraw.line([(px + rw - 10, ty), (px + rw - 1, ty)], fill=tick_color, width=2)

        # Crisp top-left 0-based slice label e.g. "S0" (or "COR S0" for extra planes)
        lbl = f"S{slice_idx}" if pshort in ("AX", "XR") else f"{pshort} S{slice_idx}"
        _draw_pill_text(
            tdraw,
            (6, 6),
            lbl,
            tile_font,
            fg=(255, 240, 130, 250),
            bg=(8, 12, 18, 220),
            pad_x=6,
            pad_y=3,
            anchor="lt",
        )

        tile_rgb = Image.alpha_composite(tile_bg, ov).convert("RGB")
        sheet.paste(tile_rgb, (ox, oy))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, format="PNG", optimize=True)


# ---------------------------------------------------------------------------
# Case Rendering Pipeline
# ---------------------------------------------------------------------------
def render_case(
    case_id: str,
    out_dir: Path,
    catalog_by_id: dict[str, dict[str, Any]],
    drive_root: Path,
    checkpoint_completed: dict[str, dict[str, Any]],
    dicom_store: str = DEFAULT_HEALTHCARE_STORE,
    source_mode: str = "auto",  # "auto", "drive", or "gcp"
    max_planes: int = 3,
    uploaded_only: bool = False,
    org_id: str = DEFAULT_ORG_ID,
) -> dict[str, Any]:
    cat_entry = catalog_by_id.get(case_id) or {}
    cp_entry = checkpoint_completed.get(case_id) or {}
    if not cat_entry and not cp_entry:
        raise ValueError(f"Case '{case_id}' not found in Drive catalog or GCP upload checkpoint.")

    modality = (cp_entry.get("modality") or cat_entry.get("modality") or "CT").upper()
    system = cp_entry.get("system") or cat_entry.get("subspecialty") or ""
    diagnosis = cp_entry.get("diagnosis") or cat_entry.get("diagnosis") or ""
    study_desc = cat_entry.get("studyDescription") or ""
    uploaded_slices = int(cp_entry.get("uploadedSlices") or 0)
    uploaded_series_uids = set(cp_entry.get("seriesInstanceUIDs") or [])
    study_uid = str(cp_entry.get("studyInstanceUID") or "").strip()

    folder_rel = cat_entry.get("folderRelPath")
    case_dir = (drive_root / folder_rel) if folder_rel else None
    drive_available = bool(case_dir is not None and case_dir.exists())

    by_series: dict[str, list[SliceSource]] = {}
    used_source = "drive"

    if source_mode == "drive":
        if not drive_available or case_dir is None:
            raise FileNotFoundError(f"Missing Drive folder for '{case_id}': {case_dir}")
        by_series = discover_case_series(
            case_dir=case_dir,
            case_modality=modality,
            uploaded_series_uids=uploaded_series_uids,
            uploaded_slices=uploaded_slices,
            org_id=org_id,
        )
    elif source_mode == "gcp":
        if not study_uid:
            raise ValueError(f"Case '{case_id}' has no studyInstanceUID in checkpoint for GCP DICOMweb fetch.")
        used_source = "gcp_dicomweb"
        by_series = discover_gcp_series(
            dicom_store=dicom_store,
            study_uid=study_uid,
            uploaded_series_uids=uploaded_series_uids,
            uploaded_slices=uploaded_slices,
            case_modality=modality,
        )
    else:
        # auto: try Drive when mounted, seamlessly fall back to GCP Cloud Healthcare DICOMweb!
        if drive_available and case_dir is not None:
            try:
                by_series = discover_case_series(
                    case_dir=case_dir,
                    case_modality=modality,
                    uploaded_series_uids=uploaded_series_uids,
                    uploaded_slices=uploaded_slices,
                    org_id=org_id,
                )
            except Exception as drive_exc:
                if not study_uid:
                    raise
                print(
                    f"[warn] Drive read failed for {case_id} ({drive_exc}); falling back to GCP DICOMweb",
                    file=sys.stderr,
                )
                by_series = {}

        if not by_series:
            if not study_uid:
                raise FileNotFoundError(
                    f"Missing Drive folder for '{case_id}' ({case_dir}) and no studyInstanceUID in checkpoint."
                )
            used_source = "gcp_dicomweb"
            by_series = discover_gcp_series(
                dicom_store=dicom_store,
                study_uid=study_uid,
                uploaded_series_uids=uploaded_series_uids,
                uploaded_slices=uploaded_slices,
                case_modality=modality,
            )

    if not by_series:
        raise RuntimeError(f"No clean diagnostic DICOM slices found for '{case_id}' (source={used_source})")

    plane_groups = select_plane_series(
        by_series=by_series,
        uploaded_series_uids=uploaded_series_uids,
        uploaded_slices=uploaded_slices,
        case_modality=modality,
        max_planes=max_planes,
        uploaded_only=uploaded_only,
        trust_actual_count=(used_source == "gcp_dicomweb"),
    )
    if not plane_groups:
        raise RuntimeError(f"No selectable diagnostic series for '{case_id}'")

    out_dir.mkdir(parents=True, exist_ok=True)
    all_images: list[str] = []
    planes_meta: list[dict[str, Any]] = []
    zip_cache: dict[str, zipfile.ZipFile] = {}

    try:
        for p_idx, grp in enumerate(plane_groups):
            plane = grp["plane"]
            suid = grp["seriesInstanceUID"]
            is_uploaded = bool(grp["uploaded"])
            series_desc = grp["seriesDescription"]
            series_mod = grp["modality"] or modality
            slices: list[SliceSource] = grp["slices"]
            n_slices = len(slices)
            if n_slices == 0:
                continue

            primary_win, secondary_win = select_clinical_windows(
                modality=series_mod,
                system=system,
                diagnosis=diagnosis,
                study_desc=study_desc,
                series_desc=series_desc,
            )

            plane_images: list[str] = []
            key_slices_meta: list[dict[str, Any]] = []
            contact_indices: list[int] = []

            # Cache decoded datasets for slices we actually render
            ds_cache: dict[int, pydicom.Dataset] = {}

            def get_ds(s_idx: int) -> pydicom.Dataset:
                if s_idx not in ds_cache:
                    ds_cache[s_idx] = load_dicom_dataset(slices[s_idx], zip_cache)
                return ds_cache[s_idx]

            is_primary_plane = p_idx == 0

            if n_slices == 1:
                # Single-image X-Ray (CR/DX) or 1-slice study -> crisp 1024px wide PNG
                fname = "slice_00.png" if is_primary_plane else f"{plane}_slice_00.png"
                out_path = (out_dir / fname).resolve()
                u8 = apply_window_to_uint8(get_ds(0), primary_win)
                render_gridded_keyframe(
                    gray_u8=u8,
                    target_size=1024,
                    mode="xray_width",
                    slice_index=0,
                    plane=plane,
                    window=primary_win,
                    out_path=out_path,
                )
                p_str = str(out_path)
                plane_images.append(p_str)
                key_slices_meta.append(
                    {
                        "role": "single",
                        "sliceIndex": 0,
                        "windowPreset": primary_win.name,
                        "windowWidth": primary_win.ww,
                        "windowCenter": primary_win.wc,
                        "path": p_str,
                    }
                )
            else:
                # Multi-slice CT / MRI / multi-view CR
                # 1. Contact sheet (up to 12 evenly spaced key slices, 384x384 tiles)
                contact_indices = sample_indices_evenly(n_slices, 12)
                sheet_slices: list[tuple[int, np.ndarray]] = []
                for s_idx in contact_indices:
                    u8 = apply_window_to_uint8(get_ds(s_idx), primary_win)
                    sheet_slices.append((s_idx, u8))

                cs_name = "contact_sheet.png" if is_primary_plane else f"{plane}_contact_sheet.png"
                cs_path = (out_dir / cs_name).resolve()
                render_contact_sheet(
                    slice_images=sheet_slices,
                    plane=plane,
                    window=primary_win,
                    total_slices=n_slices,
                    out_path=cs_path,
                    tile_size=384,
                )
                plane_images.append(str(cs_path))

                # 2. Individual larger key slices (512px with coordinate grid)
                if is_primary_plane:
                    key_picks = pick_key_slice_indices(n_slices)
                else:
                    # Secondary/tertiary planes: mid key slice (keeps total image count crisp for Codex)
                    mid_idx = int(math.floor(0.50 * (n_slices - 1) + 0.5))
                    key_picks = [("mid", mid_idx)]

                for role, s_idx in key_picks:
                    kname = f"key_{role}.png" if is_primary_plane else f"{plane}_key_{role}.png"
                    kpath = (out_dir / kname).resolve()
                    u8 = apply_window_to_uint8(get_ds(s_idx), primary_win)
                    render_gridded_keyframe(
                        gray_u8=u8,
                        target_size=512,
                        mode="key_max",
                        slice_index=s_idx,
                        plane=plane,
                        window=primary_win,
                        out_path=kpath,
                    )
                    kp_str = str(kpath)
                    plane_images.append(kp_str)
                    key_slices_meta.append(
                        {
                            "role": role,
                            "sliceIndex": s_idx,
                            "windowPreset": primary_win.name,
                            "windowWidth": primary_win.ww,
                            "windowCenter": primary_win.wc,
                            "path": kp_str,
                        }
                    )

                # 3. Optional dual-window mid-slice on primary plane (CT Chest Lung+SoftTissue, CT Neuro Brain+Bone)
                if is_primary_plane and secondary_win is not None:
                    mid_idx = int(math.floor(0.50 * (n_slices - 1) + 0.5))
                    win_slug = re.sub(r"[^a-z0-9]+", "_", secondary_win.name.lower()).strip("_")
                    alt_path = (out_dir / f"key_mid_{win_slug}.png").resolve()
                    u8_alt = apply_window_to_uint8(get_ds(mid_idx), secondary_win)
                    render_gridded_keyframe(
                        gray_u8=u8_alt,
                        target_size=512,
                        mode="key_max",
                        slice_index=mid_idx,
                        plane=plane,
                        window=secondary_win,
                        out_path=alt_path,
                    )
                    ap_str = str(alt_path)
                    plane_images.append(ap_str)
                    key_slices_meta.append(
                        {
                            "role": f"mid_{win_slug}",
                            "sliceIndex": mid_idx,
                            "windowPreset": secondary_win.name,
                            "windowWidth": secondary_win.ww,
                            "windowCenter": secondary_win.wc,
                            "path": ap_str,
                        }
                    )

            all_images.extend(plane_images)
            planes_meta.append(
                {
                    "plane": plane,
                    "seriesInstanceUID": suid,
                    "uploaded": is_uploaded,
                    "sliceCount": n_slices,
                    "windowPreset": primary_win.name,
                    "windowWidth": primary_win.ww,
                    "windowCenter": primary_win.wc,
                    "secondaryWindowPreset": secondary_win.name if (is_primary_plane and secondary_win) else None,
                    "contactSheetSlices": contact_indices,
                    "keySlices": key_slices_meta,
                    "images": plane_images,
                }
            )
    finally:
        for zf in zip_cache.values():
            try:
                zf.close()
            except Exception:
                pass

    primary = planes_meta[0]
    result = {
        "caseId": case_id,
        "source": used_source,
        "modality": modality,
        "system": system,
        "sliceCount": primary["sliceCount"],
        "primaryPlane": primary["plane"],
        "windowPreset": primary["windowPreset"],
        "windowWidth": primary["windowWidth"],
        "windowCenter": primary["windowCenter"],
        "images": all_images,
        "planes": planes_meta,
    }
    return result


def load_json(path: Path) -> dict[str, Any]:
    with open(path, "r", encoding="utf-8") as fp:
        return json.load(fp)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Render zero-PHI windowed DICOM keyframes & multi-plane contact sheets for Codex Vision."
    )
    parser.add_argument("--case-id", help="Single caseId to render.")
    parser.add_argument("--out-dir", required=True, help="Output directory for rendered PNGs.")
    parser.add_argument("--batch", type=int, default=0, help="Pre-render N completed cases from checkpoint.")
    parser.add_argument("--modality", help="Optional modality filter for --batch (CT, MR, CR).")
    parser.add_argument("--max-planes", type=int, default=3, help="Max orthogonal planes per study (default: 3).")
    parser.add_argument(
        "--uploaded-only",
        action="store_true",
        help="Render only seriesInstanceUIDs present in gcp-upload-checkpoint.json.",
    )
    parser.add_argument(
        "--source",
        choices=("auto", "drive", "gcp"),
        default="auto",
        help="DICOM source: 'auto' (Drive with automatic GCP Healthcare DICOMweb fallback), 'drive', or 'gcp'.",
    )
    parser.add_argument("--dicom-store", help="Override GCP Cloud Healthcare DICOMweb store URL.")
    parser.add_argument("--force", action="store_true", help="Re-render even if manifest already exists in --batch mode.")
    parser.add_argument("--catalog", default=str(DEFAULT_CATALOG_PATH), help="Path to onepacs-drive-catalog.json.")
    parser.add_argument("--checkpoint", default=str(DEFAULT_CHECKPOINT_PATH), help="Path to gcp-upload-checkpoint.json.")
    parser.add_argument("--drive-root", help="Override Drive root directory.")
    parser.add_argument("--org-id", default=DEFAULT_ORG_ID, help="Org ID for deterministic UID remapping (default: org_demo).")

    args = parser.parse_args()
    if not args.case_id and args.batch <= 0:
        parser.error("Provide either --case-id <id> or --batch <n>.")

    catalog_path = Path(args.catalog)
    catalog = load_json(catalog_path) if catalog_path.is_file() else {}
    drive_root = Path(args.drive_root or catalog.get("driveRoot") or r"G:\My Drive\OnePacs_MRI_Teaching_Platform")
    catalog_by_id = {c["id"]: c for c in catalog.get("cases", []) if "id" in c}

    checkpoint_path = Path(args.checkpoint)
    checkpoint_completed: dict[str, dict[str, Any]] = {}
    dicom_store = (args.dicom_store or DEFAULT_HEALTHCARE_STORE).rstrip("/")
    if checkpoint_path.is_file():
        cp = load_json(checkpoint_path)
        checkpoint_completed = cp.get("completed", {}) or {}
        if not args.dicom_store and cp.get("dicomStore"):
            dicom_store = str(cp["dicomStore"]).rstrip("/")

    out_dir = Path(args.out_dir).resolve()

    if args.case_id:
        res = render_case(
            case_id=args.case_id,
            out_dir=out_dir,
            catalog_by_id=catalog_by_id,
            drive_root=drive_root,
            checkpoint_completed=checkpoint_completed,
            dicom_store=dicom_store,
            source_mode=args.source,
            max_planes=args.max_planes,
            uploaded_only=args.uploaded_only,
            org_id=args.org_id,
        )
        print(json.dumps(res, separators=(",", ":")))
        return 0

    # Batch mode
    candidates = list(checkpoint_completed.keys())
    if args.modality:
        m_up = args.modality.upper()
        candidates = [
            cid for cid in candidates
            if (checkpoint_completed[cid].get("modality") or "").upper() == m_up
        ]
    chosen = candidates[: args.batch]
    rendered: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    for cid in chosen:
        case_out = out_dir / cid
        manifest_path = case_out / "manifest.json"
        if not args.force and manifest_path.is_file():
            try:
                existing = load_json(manifest_path)
                if existing.get("images") and all(Path(p).is_file() for p in existing["images"]):
                    rendered.append(existing)
                    continue
            except Exception:
                pass
        try:
            res = render_case(
                case_id=cid,
                out_dir=case_out,
                catalog_by_id=catalog_by_id,
                drive_root=drive_root,
                checkpoint_completed=checkpoint_completed,
                dicom_store=dicom_store,
                source_mode=args.source,
                max_planes=args.max_planes,
                uploaded_only=args.uploaded_only,
                org_id=args.org_id,
            )
            with open(manifest_path, "w", encoding="utf-8") as fp:
                json.dump(res, fp, indent=2)
            rendered.append(res)
            print(f"[ok] {cid} ({res['source']}, {res['modality']}, {len(res['planes'])} planes, {len(res['images'])} imgs)", file=sys.stderr)
        except Exception as exc:
            errors.append({"caseId": cid, "error": str(exc)})
            print(f"[err] {cid}: {exc}", file=sys.stderr)

    summary = {"count": len(rendered), "failed": len(errors), "cases": rendered, "errors": errors}
    print(json.dumps(summary, separators=(",", ":")))
    return 0 if rendered or not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
