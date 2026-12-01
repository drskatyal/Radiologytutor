#!/usr/bin/env python3
r"""
Build a fast local index joining:
  1. All 2,591 non-US downloaded positive teaching cases in
     G:\My Drive\OnePacs_MRI_Teaching_Platform\
  2. The full OnePacs radiology report archive in
     D:\Users\Suneel\Downloads\*onepacs*.json (CT, MR, CR/DX only — NO US).

Outputs (stored in local gitignored directory .local-data/):
  - onepacs-reports.sqlite   (indexed by study_pk and study_iuid, de-identified)
  - onepacs-drive-catalog.json (de-identified browsable catalog for CLI + Studio Importer)
"""

import glob
import json
import os
import re
import sqlite3
import sys

DRIVE_ROOT = r"G:\My Drive\OnePacs_MRI_Teaching_Platform"
DOWNLOADS_DIR = r"D:\Users\Suneel\Downloads"
OUT_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".local-data"
)
os.makedirs(OUT_DIR, exist_ok=True)
DB_PATH = os.path.join(OUT_DIR, "onepacs-reports.sqlite")
CATALOG_PATH = os.path.join(OUT_DIR, "onepacs-drive-catalog.json")

POSITIVE_BANKS = [
    ("Rare_25_Quiz_Lecture", "Rare 25 Quiz"),
    ("Lines_and_Tubes", "Lines & Tubes"),
    ("CT_Teaching_Cases_Top500", "CT Top 500"),
    ("Teaching_Cases_Top500", "MRI Top 500"),
    ("XRay_Teaching_Cases", "X-Ray Bank"),
    ("Anatomical_Variants", "Anatomical Variants"),
    ("Master_CT_Teaching", "Master CT Bank"),
    ("Master_MR_Teaching", "Master MRI Bank"),
    ("Master_XR_Teaching", "Master X-Ray Bank"),
    ("Teaching_Cases_Extra", "Extra Teaching"),
]

DROP_LINE_PATTERNS = [
    re.compile(r"^\s*(?:patient\s*(?:name|id|dob|birth\s*date|address|phone|mrn)|mrn|medical\s*record(?:\s*number)?|dob|date\s*of\s*birth)\s*[:=#]", re.I),
    re.compile(r"^\s*(?:accession(?:\s*(?:no|num|number|#))?|order(?:\s*(?:no|num|number|#))?|exam\s*id|study\s*id|visit\s*#?)\s*[:=#]", re.I),
    re.compile(r"^\s*(?:exam\s*date|study\s*date|report\s*date|dictation\s*date|service\s*date|date\s*of\s*(?:exam|service|study))\s*[:=#]", re.I),
    re.compile(r"^\s*(?:referring|ordering|attending|performing|reading|interpreting|signing)\s*(?:physician|doctor|provider|clinician|md|radiologist)?\s*[:=#]", re.I),
    re.compile(r"^\s*(?:electronically\s+signed|signed\s+by|dictated\s+by|transcribed\s+by|verified\s+by|approved\s+by|finalized\s+by|interpreted\s+by|read\s+by|radiologist)\s*[:=#]", re.I),
    re.compile(r"^\s*(?:facility|institution|hospital|clinic|site|location|department\s+address|phone|fax)\s*[:=#]", re.I),
    re.compile(r"^\s*(?:electronically\s+signed|report\s+signed|dictated|verified)\b.*\b(?:m\.?d\.?|d\.?o\.?|m\.?b\.?b\.?s\.?|f\.?r\.?c\.?r\.?|gmt|utc|est|pst|cst|mst)\b", re.I),
    re.compile(r"^\s*critical\s+(?:results?|findings?)\s+(?:were\s+)?(?:communicated|called|discussed|relayed)\b", re.I),
]

INLINE_RULES = [
    (re.compile(r"\b(?!SYNTHETIC\^TEST\b)[A-Z][A-Z'-]{1,24}\^[A-Z][A-Z'-]{1,24}(?:\^[A-Z][A-Z'-]{0,24})?\b"), ""),
    (re.compile(r"\b(?:Dr\.?|Doctor)\s+[A-Z][a-z]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z'-]+){0,2}\b"), "the clinician"),
    (re.compile(r"\b[A-Z][A-Za-z'-]+(?:\s+[A-Z]\.?)?\s+[A-Z][A-Za-z'-]+,\s*(?:M\.?D\.?|D\.?O\.?|P\.?A\.?-?C?|N\.?P\.?|M\.?B\.?B\.?S\.?|F\.?R\.?C\.?R\.?)\b"), "[Clinician]"),
    (re.compile(r"\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b", re.I), "[date]"),
    (re.compile(r"\b\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4}\b", re.I), "[date]"),
    (re.compile(r"\b\d{4}-\d{1,2}-\d{1,2}\b"), "[date]"),
    (re.compile(r"\b(?:0?[1-9]|1[0-2])[/-](?:0?[1-9]|[12]\d|3[01])[/-](?:19|20)?\d{2}\b"), "[date]"),
    (re.compile(r"\b(?:at\s+)?\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?(?:\s*(?:GMT|UTC|EST|EDT|CST|CDT|MST|MDT|PST|PDT|IST))?\b", re.I), ""),
    (re.compile(r"\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b"), "[phone]"),
    (re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.I), "[email]"),
    (re.compile(r"\b\d{3}-\d{2}-\d{4}\b"), "[id]"),
    (re.compile(r"\b(?:patient\s*(?:name|id|birth\s*date)|mrn|accession(?:\s*number)?|referring\s*physician)\s*[:=#]\s*[^\n,;]+", re.I), ""),
]


def deid_report(raw: str, accession: str = "") -> str:
    if not raw or not raw.strip():
        return ""
    s = raw.replace("\r\n", "\n").replace("\r", "\n")
    if accession and len(accession.strip()) >= 4:
        s = re.sub(re.escape(accession.strip()), "", s, flags=re.I)
    kept = [ln for ln in s.split("\n") if not any(rx.search(ln) for rx in DROP_LINE_PATTERNS)]
    s = "\n".join(kept)
    for rx, repl in INLINE_RULES:
        s = rx.sub(repl, s)
    s = re.sub(r"\bon\s+\[date\]\s*", "", s, flags=re.I)
    s = re.sub(r"\bdated\s+\[date\]", "from prior exam", s, flags=re.I)
    s = s.replace("[date]", "prior")
    s = re.sub(r"[ \t]{2,}", " ", s)
    s = re.sub(r" *\n *", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def is_ultrasound(mod: str, text: str = "") -> bool:
    u = f"{mod} {text}".upper()
    tokens = re.split(r"[\\/,;\s]+", u)
    return "US" in tokens or "ULTRASOUND" in tokens


def norm_modality(raw: str, bank: str) -> str:
    u = (raw or "").upper()
    toks = [t for t in re.split(r"[\\/,;\s]+", u) if t]
    if "MR" in toks or "MRI" in toks or "MRA" in toks:
        return "MR"
    if "CT" in toks or "CTA" in toks:
        return "CT"
    if "CR" in toks or "DX" in toks or "XR" in toks or "XRAY" in toks:
        return "CR"
    if "MR" in bank.upper() or bank == "Teaching_Cases_Top500":
        return "MR"
    if "XR" in bank.upper() or "XRAY" in bank.upper():
        return "CR"
    return "CT"


def norm_difficulty(raw: str, bank: str) -> str:
    s = (raw or "").strip().lower()
    if s in ("easy", "beginner"):
        return "beginner"
    if s in ("hard", "advanced") or bank == "Rare_25_Quiz_Lecture":
        return "advanced"
    return "intermediate"


def build_report_db():
    print("1) Indexing full OnePacs reports (non-US) into SQLite...", flush=True)
    if os.path.exists(DB_PATH):
        os.remove(DB_PATH)
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()
    cur.execute(
        """
        CREATE TABLE reports (
            study_pk TEXT PRIMARY KEY,
            study_iuid TEXT,
            modality TEXT,
            study_desc TEXT,
            age TEXT,
            sex TEXT,
            report_text TEXT
        )
        """
    )
    cur.execute("CREATE INDEX idx_reports_iuid ON reports(study_iuid)")

    files = sorted(glob.glob(os.path.join(DOWNLOADS_DIR, "*onepacs*.json")))
    inserted = 0
    for idx, fp in enumerate(files, 1):
        fname = os.path.basename(fp).lower()
        if "_us_" in fname:
            continue
        try:
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                arr = json.load(f)
        except Exception as e:
            print(f"  skip {fname}: {e}")
            continue
        batch = []
        for item in arr:
            pk = str(item.get("studyPk") or "").strip()
            txt = (item.get("reportText") or "").strip()
            if not pk or not txt:
                continue
            mod = str(item.get("modality") or "")
            if is_ultrasound(mod):
                continue
            acc = str(item.get("accessionNumber") or "")
            iuid = str(item.get("studyIuid") or "").strip()
            clean_txt = deid_report(txt, acc)
            if not clean_txt:
                continue
            batch.append((
                pk,
                iuid,
                mod,
                str(item.get("studyDescription") or "").strip(),
                str(item.get("age") or "").strip(),
                str(item.get("sex") or "").strip(),
                clean_txt,
            ))
        if batch:
            cur.executemany(
                "INSERT OR REPLACE INTO reports VALUES (?,?,?,?,?,?,?)", batch
            )
            inserted += len(batch)
        if idx % 30 == 0 or idx == len(files):
            conn.commit()
            print(f"  processed {idx}/{len(files)} files ({inserted} reports indexed)", flush=True)

    conn.commit()
    return conn


def build_drive_catalog(conn: sqlite3.Connection):
    print("2) Scanning G: Drive non-US positive teaching cases...", flush=True)
    cur = conn.cursor()
    entries = []
    seen_pks = set()
    matched_full = 0

    for bank_dir, bank_label in POSITIVE_BANKS:
        p = os.path.join(DRIVE_ROOT, bank_dir)
        if not os.path.exists(p):
            continue
        stack = [p]
        bank_count = 0
        while stack:
            cur_dir = stack.pop()
            try:
                with os.scandir(cur_dir) as it:
                    children = list(it)
            except OSError:
                continue
            names = {e.name for e in children}
            if "case_card.json" in names:
                has_zip = "dicoms.zip" in names
                has_dir = "dicoms" in names
                if not has_zip and not has_dir:
                    continue
                card_path = os.path.join(cur_dir, "case_card.json")
                try:
                    with open(card_path, "r", encoding="utf-8", errors="replace") as f:
                        card = json.load(f)
                except Exception:
                    continue
                mod_raw = card.get("Modality_Group") or card.get("Modality") or ""
                if is_ultrasound(mod_raw, bank_dir):
                    continue
                pk = str(card.get("StudyPk") or "").strip()
                iuid = str(card.get("Study_Instance_UID") or "").strip()
                acc = str(card.get("Accession_Number") or "").strip()

                # Deduplicate across overlapping Top500 / Master banks (keep highest-priority bank first)
                dedup_key = pk or iuid or cur_dir
                if dedup_key in seen_pks:
                    continue
                seen_pks.add(dedup_key)

                # Look up full de-identified report by StudyPk or Study_Instance_UID
                full_report = ""
                row = None
                if pk:
                    row = cur.execute("SELECT report_text, study_desc, age, sex FROM reports WHERE study_pk=?", (pk,)).fetchone()
                if not row and iuid:
                    row = cur.execute("SELECT report_text, study_desc, age, sex FROM reports WHERE study_iuid=?", (iuid,)).fetchone()
                if row and row[0]:
                    full_report = row[0]
                    matched_full += 1
                else:
                    # Fallback to de-identified card Clinical_History + Impression / Report_Excerpt
                    parts = []
                    hist = deid_report(str(card.get("Clinical_History") or ""), acc)
                    imp = deid_report(str(card.get("Impression") or card.get("Report_Excerpt") or ""), acc)
                    if hist:
                        parts.append(f"CLINICAL HISTORY:\n{hist}")
                    if imp:
                        parts.append(f"IMPRESSION:\n{imp}")
                    full_report = "\n\n".join(parts)

                diagnosis = (
                    card.get("Diagnosis")
                    or card.get("Variant")
                    or card.get("Device_Category")
                    or os.path.basename(cur_dir)
                ).strip()
                subspecialty = (
                    card.get("System_Module")
                    or card.get("Subspecialty")
                    or card.get("System")
                    or card.get("Device_Category")
                    or bank_label
                ).strip()
                difficulty = norm_difficulty(str(card.get("Difficulty") or ""), bank_dir)
                modality = norm_modality(str(mod_raw), bank_dir)
                dicom_count = int(card.get("DICOM_File_Count") or card.get("Image_Count") or 0)
                age = str(card.get("Age") or (row[2] if row else "") or "").strip()
                sex = str(card.get("Sex") or (row[3] if row else "") or "").strip()
                if not age and card.get("Age_Sex"):
                    age = str(card.get("Age_Sex"))
                study_desc = deid_report(str(card.get("Study_Description") or (row[1] if row else "") or ""), acc)
                impression_clean = deid_report(str(card.get("Impression") or card.get("Report_Excerpt") or ""), acc)
                history_clean = deid_report(str(card.get("Clinical_History") or ""), acc)

                # Build stable slug ID (no PHI, no accession number!)
                slug_base = re.sub(r"[^a-z0-9]+", "-", f"{modality}-{diagnosis}".lower()).strip("-")[:48]
                case_key = f"op-{slug_base}-{pk[-6:] if pk else len(entries)}"

                entries.append({
                    "id": case_key,
                    "collection": bank_dir,
                    "collectionLabel": bank_label,
                    "diagnosis": diagnosis,
                    "modality": modality,
                    "subspecialty": subspecialty,
                    "pathologyCategory": str(card.get("Pathology_Category") or "").strip(),
                    "difficulty": difficulty,
                    "qualityScore": int(card.get("Quality_Score") or 100),
                    "age": age,
                    "sex": sex,
                    "dicomFileCount": dicom_count,
                    "studyDescription": study_desc,
                    "clinicalHistory": history_clean,
                    "impression": impression_clean,
                    "hasFullReport": bool(row and row[0]),
                    "rawReport": full_report,
                    "folderRelPath": os.path.relpath(cur_dir, DRIVE_ROOT),
                    "dicomSource": "dicoms.zip" if has_zip else "dicoms",
                })
                bank_count += 1
                continue

            for e in children:
                if e.is_dir(follow_symlinks=False) and e.name.lower() != "dicoms":
                    stack.append(e.path)

        print(f"  {bank_dir:28s}: {bank_count:4d} unique non-US cases", flush=True)

    # Sort best quality & full report first
    entries.sort(key=lambda x: (-int(x["hasFullReport"]), -x["qualityScore"], x["dicomFileCount"] or 99999))
    with open(CATALOG_PATH, "w", encoding="utf-8") as f:
        json.dump(
            {
                "generatedAt": __import__("datetime").datetime.utcnow().isoformat() + "Z",
                "driveRoot": DRIVE_ROOT,
                "totalCases": len(entries),
                "matchedFullReports": matched_full,
                "cases": entries,
            },
            f,
            ensure_ascii=False,
        )
    print(f"\nDONE! Catalog written: {len(entries)} unique non-US positive cases ({matched_full} matched with full radiology reports) -> {CATALOG_PATH}")


if __name__ == "__main__":
    conn = build_report_db()
    try:
        build_drive_catalog(conn)
    finally:
        conn.close()
