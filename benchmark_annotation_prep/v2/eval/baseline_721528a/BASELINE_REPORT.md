# Phase 3.77c — Extended Real-World Extraction Baseline Report (`721528a` vs `realworld-v2.0.0-provisional`)

- **Base Commit:** `721528a3081c2a282712c2b105e6f6e97f936c61`
- **Dataset:** `realworld-v2.0.0-provisional` (`PROVISIONAL_SINGLE_REVIEWER`, 11 pages, 205 GT SKUs, 622 GT attributes)

## 1. Per-Page Breakdown (All 11 Pages)

| Document | Page | Status | GT | Pred | TP | FP | FN | Precision | Recall | F1 |
| :--- | :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `legrand-dpx3-250tm` | p1 | HAS_PRODUCT_RECORDS | 26 | 26 | 26 | 0 | 0 | 1 | 1 | 1 |
| `legrand-dpx3-250tm` | p8 | HAS_PRODUCT_RECORDS | 43 | 0 | 0 | 0 | 43 | 1 | 0 | 0 |
| `legrand-dpx3-250tm` | p9 | HAS_PRODUCT_RECORDS | 17 | 0 | 0 | 0 | 17 | 1 | 0 | 0 |
| `legrand-dpx3-250tm` | p10 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p4 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p56 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p68 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p72 | HAS_PRODUCT_RECORDS | 37 | 37 | 37 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p73 | HAS_PRODUCT_RECORDS | 49 | 49 | 49 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p74 | HAS_PRODUCT_RECORDS | 22 | 22 | 22 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p82 | HAS_PRODUCT_RECORDS | 11 | 11 | 11 | 0 | 0 | 1 | 1 | 1 |

## 2. Product Family Audit (145 Matched TPs)

- Exact match: `0/145` | Normalized match: `0/145` | Predicted null/empty: `53`

| `document_id \| GT product_family \| Predicted product_family` | Count |
| :--- | ---: |
| `schneider-easypact-ezc | EasyPact EZC100H | "EasyPact EZC100H 1P 25 kA - 2P 50 kA 220/240 V"` | 26 |
| `legrand-dpx3-250tm | DPX³ 250 | "Circuit breakers"` | 24 |
| `schneider-easypact-ezc | EasyPact EZC100/125F | null` | 14 |
| `schneider-easypact-ezc | EasyPact EZC100/125N | null` | 14 |
| `schneider-easypact-ezc | EasyPact EZC100/125H | null` | 14 |
| `schneider-easypact-ezc | EasyPact EZC100N | "EasyPact EZC100N 1P 18 kA 220/240 V"` | 11 |
| `schneider-easypact-ezc | EasyPact EZC100N | "EasyPact EZC100N 4P 15 kA 400/415 V"` | 11 |
| `schneider-easypact-ezc | EasyPact EZC100H | null` | 11 |
| `schneider-easypact-ezc | EasyPact EZC100B | "EasyPact EZC100B 3P 7.5 kA 400/415 V"` | 7 |
| `schneider-easypact-ezc | EasyPact EZC400N | "EasyPact EZC400N 3P 36 kA 400/415 V"` | 4 |
| `schneider-easypact-ezc | EasyPact EZC400H | "EasyPact EZC400H 3P 50 kA 400/415 V"` | 3 |
| `legrand-dpx3-250tm | DPX³-I 250 | "Switches"` | 2 |
| `schneider-easypact-ezc | EasyPact EZC400N | "EasyPact EZC400N 4P 36 kA 400/415 V"` | 2 |
| `schneider-easypact-ezc | EasyPact EZC400H | "EasyPact EZC400H 4P 50 kA 400/415 V"` | 2 |

## 3. Per-`attribute_key` Breakdown

| Key | GT (All) | GT (TPs) | Pred (TPs) | Key TP | Key+Raw TP | Key+Norm TP | Key+Norm+Cond TP | GT w/ Cond | Pred Cond Empty |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `poles` | 153 | 145 | 119 | 119 | 26 | 119 | 119 | 0 | 0 |
| `rated_current` | 146 | 145 | 91 | 91 | 91 | 91 | 26 | 0 | 0 |
| `breaking_capacity` | 143 | 143 | 117 | 117 | 24 | 117 | 117 | 119 | 0 |
| `trip_unit` | 119 | 119 | 93 | 93 | 40 | 0 | 0 | 0 | 0 |
| `voltage_rating` | 18 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `maximum_power` | 14 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `key_code` | 10 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `opening_time` | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `ip_rating` | 4 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `pack_quantity` | 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `cable_cross_section_flex` | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `cable_cross_section_rigid` | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

## 4. Provenance Completeness (145 Mapped Predictions)

- Products with valid page & non-empty evidence: `145/145` (100%)
- Attributes with valid page & non-empty evidence: `420/420` (100%)

## 5. Value Mismatch Samples (Key Matched, Normalized Value Failed — Top 10)

| Count | Example |
| ---: | :--- |
| 15 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="With thermal magnetic trip unit" (val="thermal magnetic", unit=null, norm=thermal magnetic)` |
| 14 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="With thermal magnetic trip unit" (val="thermal magnetic (3t)", unit=null, norm=thermal magnetic (3t))` |
| 14 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="EasyPact EZC100/125F 3P 10 kA 400/415 V With thermal magnetic trip unit" (val="thermal magnetic (3t)", unit=null, norm=thermal magnetic (3t))` |
| 14 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="EasyPact EZC100/125N 3P 15 kA 400/415 V With thermal magnetic trip unit" (val="thermal magnetic (3t)", unit=null, norm=thermal magnetic (3t))` |
| 14 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="EasyPact EZC100/125H 3P 30 kA 400/415 V With thermal magnetic trip unit" (val="thermal magnetic (3t)", unit=null, norm=thermal magnetic (3t))` |
| 11 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="With thermal magnetic trip unit" (val="thermal magnetic (1t)", unit=null, norm=thermal magnetic (1t))` |
| 11 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="EasyPact EZC100H 4P 30 kA 400/415 V With thermal magnetic trip unit" (val="thermal magnetic", unit=null, norm=thermal magnetic)` |

## 6. Operating Condition Mismatch Samples (Key + Norm Value Matched, Condition Failed — Top 10)

| Count | Example |
| ---: | :--- |
| 18 | `rated_current | gt_cond=null | pred_cond={"poles":"3P","configuration":"3P 3t","voltage":"400/415 V"}` |
| 15 | `rated_current | gt_cond=null | pred_cond={"voltage":"400/415 V","poles":"4P","configuration":"4P 3t"}` |
| 11 | `rated_current | gt_cond=null | pred_cond={"poles":"1P","configuration":"1P 1t","voltage":"220/240 V"}` |
| 11 | `rated_current | gt_cond=null | pred_cond={"poles":"4P","configuration":"4P 3t","voltage":"400/415 V"}` |
| 10 | `rated_current | gt_cond=null | pred_cond={"voltage":"400/415 V","poles":"3P","configuration":"3P 3t"}` |

## 7. Missed SKUs Summary (60 FN — Grouped by Page & Section)

| Page / Section | Missed Count | Sample SKUs |
| :--- | ---: | :--- |
| `legrand-dpx3-250tm p8 | 8.1 Releases / shunt releases with voltage` | 6 | `4 210 12`, `4 210 13`, `4 210 14`, `4 210 15` |
| `legrand-dpx3-250tm p8 | 8.1 Releases / undervoltage releases with voltage` | 8 | `4 210 18`, `4 210 19`, `4 210 20`, `4 210 21` |
| `legrand-dpx3-250tm p8 | 8.1 Releases / time-lag undervoltage releases (800 ms)` | 3 | `0 261 90`, `0 261 91`, `4 210 98` |
| `legrand-dpx3-250tm p8 | 8.2 Auxiliary contact` | 4 | `4 210 44`, `4 210 10`, `4 210 48`, `4 210 11` |
| `legrand-dpx3-250tm p8 | 8.3 Rotary handles / Direct (with auxiliary option and compatible XL³)` | 2 | `4 210 00`, `4 210 02` |
| `legrand-dpx3-250tm p8 | 8.3 Rotary handles / Vari-depth handle IP55 (with auxiliary option and compatible XL³)` | 2 | `4 210 04`, `4 210 05` |
| `legrand-dpx3-250tm p8 | 8.3 Rotary handles / Locking accessories (for rotary handle with auxiliary option)` | 8 | `4 210 06`, `4 210 07`, `4 210 08`, `4 210 09` |
| `legrand-dpx3-250tm p8 | 8.3 Rotary handles / Direct (general pourpose)` | 2 | `4 201 60`, `4 201 73` |
| `legrand-dpx3-250tm p8 | 8.3 Rotary handles / Vari-depth handle IP55 (general pourpose)` | 2 | `4 201 61`, `4 201 74` |
| `legrand-dpx3-250tm p8 | 8.3 Rotary handles / Locking accessories (for rotary handle general pourpose)` | 6 | `4 201 64`, `4 201 65`, `4 201 66`, `4 201 67` |
| `legrand-dpx3-250tm p9 | 8.4 Connection accessories / Cage terminals` | 4 | `4 210 30`, `4 210 31`, `4 210 79`, `4 210 80` |
| `legrand-dpx3-250tm p9 | 8.4 Connection accessories / Front spreaders` | 2 | `4 210 34`, `4 210 35` |
| `legrand-dpx3-250tm p9 | 8.4 Connection accessories / Fixing plates` | 2 | `4 210 72`, `4 210 69` |
| `legrand-dpx3-250tm p9 | 8.5 Mechanical accessories / Insulated shields (phase barriers)` | 1 | `4 210 70` |
| `legrand-dpx3-250tm p9 | 8.5 Mechanical accessories / Sealable terminal shields` | 2 | `4 210 56`, `4 210 57` |
| `legrand-dpx3-250tm p9 | 8.5 Mechanical accessories / Padlocks` | 1 | `4 210 49` |
| `legrand-dpx3-250tm p9 | 8.5 Mechanical accessories / Interlock` | 1 | `4 210 58` |
| `legrand-dpx3-250tm p9 | 8.6 Motor operator` | 1 | `4 210 60` |
| `legrand-dpx3-250tm p9 | 8.6 Motor operator / Locking accessories for side motor operator` | 3 | `4 210 65`, `4 210 66`, `4 210 67` |

## 8. Sample Raw Predicted Objects (`extractFromBuffer`)

### `LEG-P01` Sample
```json
{
  "sku": "4 202 05",
  "name": "Circuit breakers",
  "category": null,
  "productFamily": "Circuit breakers",
  "nameResolutionStatus": "family_fallback",
  "confidence": 0.852,
  "locator": {
    "page": 1,
    "sheet": "P1-T2",
    "row": 5
  },
  "attributes": [
    {
      "key": "poles",
      "label": "Number of poles",
      "value": "3",
      "rawValue": "3P",
      "unit": null,
      "conditions": null,
      "conditionSignature": null,
      "sourceContext": "100 | 4 202 05 | 4 202 15 | 4 202 35 | 4 202 45",
      "locator": {
        "page": 1,
        "sheet": "P1-T2",
        "row": 5
      }
    },
    {
      "key": "current",
      "label": "Rated current",
      "value": "100",
      "rawValue": "100",
      "unit": "A",
      "conditions": null,
      "conditionSignature": "",
      "sourceContext": "100 | 4 202 05 | 4 202 15 | 4 202 35 | 4 202 45",
      "locator": {
        "page": 1,
        "sheet": "P1-T2",
        "row": 5
      }
    },
    {
      "key": "breaking_capacity",
      "label": "Breaking capacity",
      "value": "25",
      "rawValue": "25 kA",
      "unit": "kA",
      "conditions": null,
      "conditionSignature": null,
      "sourceContext": "P1-T2-R2/P1-T2-R2-C2: 25 kA ; 100 | 4 202 05 | 4 202 15 | 4 202 35 | 4 202 45",
      "locator": {
        "page": 1,
        "sheet": "P1-T2",
        "row": 5
      }
    }
  ],
  "sourcesCount": 7
}
```

### `SCH-P72` Sample
```json
{
  "sku": "EZC100N1015",
  "name": "EasyPact EZC100N 1P 18 kA 220/240 V",
  "category": null,
  "productFamily": "EasyPact EZC100N 1P 18 kA 220/240 V",
  "nameResolutionStatus": "family_fallback",
  "confidence": 0.87,
  "locator": {
    "page": 72,
    "sheet": "P72-T0",
    "row": 4
  },
  "attributes": [
    {
      "key": "poles",
      "label": "Number of poles",
      "value": "1",
      "rawValue": "1P",
      "unit": null,
      "conditions": null,
      "conditionSignature": null,
      "sourceContext": "15 A | EZC100N1015",
      "locator": {
        "page": 72,
        "sheet": "P72-T0",
        "row": 4
      }
    },
    {
      "key": "current",
      "label": "Rated current",
      "value": "15",
      "rawValue": "15 A",
      "unit": "A",
      "conditions": {
        "poles": "1P",
        "configuration": "1P 1t",
        "voltage": "220/240 V"
      },
      "conditionSignature": "configuration=1P 1t|poles=1P|voltage=220/240 V",
      "sourceContext": "15 A | EZC100N1015",
      "locator": {
        "page": 72,
        "sheet": "P72-T0",
        "row": 4
      }
    },
    {
      "key": "breaking_capacity",
      "label": "Breaking capacity",
      "value": "18",
      "rawValue": "EasyPact EZC100N 1P 18 kA 220/240 V",
      "unit": "kA",
      "conditions": {
        "voltage": "220/240 V"
      },
      "conditionSignature": "voltage=220/240 V",
      "sourceContext": "EasyPact EZC100N 1P 18 kA 220/240 V [banner P72-T0 row 1]",
      "locator": {
        "page": 72,
        "sheet": "P72-T0",
        "row": 1
      }
    },
    {
      "key": "trip_unit",
      "label": "Trip unit",
      "value": "thermal magnetic (1t)",
      "rawValue": "With thermal magnetic trip unit",
      "unit": null,
      "conditions": null,
      "conditionSignature": "",
      "sourceContext": "With thermal magnetic trip unit [banner P72-T0 row 2]",
      "locator": {
        "page": 72,
        "sheet": "P72-T0",
        "row": 2
      }
    }
  ],
  "sourcesCount": 8
}
```
