# Phase 3.77c — Extended Real-World Extraction Baseline Report (`721528a` vs `realworld-v2.0.0-provisional`)

- **Base Commit:** `721528a3081c2a282712c2b105e6f6e97f936c61`
- **Dataset:** `realworld-v2.0.0-provisional` (`PROVISIONAL_SINGLE_REVIEWER`, 11 pages, 205 GT SKUs, 622 GT attributes)

## 1. Per-Page Breakdown (All 11 Pages)

| Document | Page | Status | GT | Pred | TP | FP | FN | Precision | Recall | F1 |
| :--- | :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `legrand-dpx3-250tm` | p1 | HAS_PRODUCT_RECORDS | 26 | 26 | 26 | 0 | 0 | 1 | 1 | 1 |
| `legrand-dpx3-250tm` | p8 | HAS_PRODUCT_RECORDS | 43 | 43 | 43 | 0 | 0 | 1 | 1 | 1 |
| `legrand-dpx3-250tm` | p9 | HAS_PRODUCT_RECORDS | 17 | 17 | 17 | 0 | 0 | 1 | 1 | 1 |
| `legrand-dpx3-250tm` | p10 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p4 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p56 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p68 | NO_PRODUCT_RECORD | 0 | 0 | 0 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p72 | HAS_PRODUCT_RECORDS | 37 | 37 | 37 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p73 | HAS_PRODUCT_RECORDS | 49 | 49 | 49 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p74 | HAS_PRODUCT_RECORDS | 22 | 22 | 22 | 0 | 0 | 1 | 1 | 1 |
| `schneider-easypact-ezc` | p82 | HAS_PRODUCT_RECORDS | 11 | 11 | 11 | 0 | 0 | 1 | 1 | 1 |

## 2. Product Family Audit (145 Matched TPs)

- Exact match: `119/145` | Normalized match: `119/145` | Predicted null/empty: `0`

| `document_id \| GT product_family \| Predicted product_family` | Count |
| :--- | ---: |
| `schneider-easypact-ezc | EasyPact EZC100H | "EasyPact EZC100H"` | 37 |
| `legrand-dpx3-250tm | DPX³ 250 | "Circuit breakers"` | 24 |
| `schneider-easypact-ezc | EasyPact EZC100N | "EasyPact EZC100N"` | 22 |
| `schneider-easypact-ezc | EasyPact EZC100/125F | "EasyPact EZC100/125F"` | 14 |
| `schneider-easypact-ezc | EasyPact EZC100/125N | "EasyPact EZC100/125N"` | 14 |
| `schneider-easypact-ezc | EasyPact EZC100/125H | "EasyPact EZC100/125H"` | 14 |
| `schneider-easypact-ezc | EasyPact EZC100B | "EasyPact EZC100B"` | 7 |
| `schneider-easypact-ezc | EasyPact EZC400N | "EasyPact EZC400N"` | 6 |
| `schneider-easypact-ezc | EasyPact EZC400H | "EasyPact EZC400H"` | 5 |
| `legrand-dpx3-250tm | DPX³-I 250 | "Switches"` | 2 |

## 3. Per-`attribute_key` Breakdown

| Key | GT (All) | GT (TPs) | Pred (TPs) | Key TP | Key+Raw TP | Key+Norm TP | Key+Norm+Cond TP | GT w/ Cond | Pred Cond Empty |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `poles` | 153 | 153 | 149 | 149 | 149 | 149 | 149 | 0 | 0 |
| `rated_current` | 146 | 146 | 146 | 146 | 145 | 146 | 146 | 0 | 0 |
| `breaking_capacity` | 143 | 143 | 143 | 143 | 24 | 143 | 143 | 119 | 0 |
| `trip_unit` | 119 | 119 | 119 | 119 | 119 | 0 | 0 | 0 | 0 |
| `voltage_rating` | 18 | 18 | 18 | 18 | 17 | 4 | 4 | 0 | 0 |
| `maximum_power` | 14 | 14 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `key_code` | 10 | 10 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `opening_time` | 8 | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `ip_rating` | 4 | 4 | 3 | 3 | 3 | 3 | 3 | 0 | 0 |
| `pack_quantity` | 3 | 3 | 3 | 3 | 3 | 3 | 3 | 0 | 0 |
| `cable_cross_section_flex` | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `cable_cross_section_rigid` | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

## 4. Provenance Completeness (145 Mapped Predictions)

- Products with valid page & non-empty evidence: `205/205` (100%)
- Attributes with valid page & non-empty evidence: `581/581` (100%)

## 5. Value Mismatch Samples (Key Matched, Normalized Value Failed — Top 10)

| Count | Example |
| ---: | :--- |
| 119 | `trip_unit | gt="With thermal magnetic trip unit" (norm=thermal_magnetic) | pred_raw="With thermal magnetic trip unit" (val="thermal magnetic", unit=null, norm=thermal magnetic)` |
| 2 | `voltage_rating | gt="12 Vac and dc" (norm=12) | pred_raw="12 Vac and dc" (val="12 Vac and dc", unit="V", norm=12 v)` |
| 2 | `voltage_rating | gt="24 Vac and dc" (norm=24) | pred_raw="24 Vac and dc" (val="24 Vac and dc", unit="V", norm=24 v)` |
| 2 | `voltage_rating | gt="48 Vac and dc" (norm=48) | pred_raw="48 Vac and dc" (val="48 Vac and dc", unit="V", norm=48 v)` |
| 1 | `voltage_rating | gt="110÷130 Vac" (norm=110) | pred_raw="110÷130 Vac" (val="110÷130 Vac", unit="V", norm=110 v)` |
| 1 | `voltage_rating | gt="220÷277 Vac" (norm=220) | pred_raw="220÷277 Vac" (val="220÷277 Vac", unit="V", norm=220 v)` |
| 1 | `voltage_rating | gt="380÷480 Vac" (norm=380) | pred_raw="380÷480 Vac" (val="380÷480 Vac", unit="V", norm=380 v)` |
| 1 | `voltage_rating | gt="110÷130 Vac and dc" (norm=110) | pred_raw="110÷130 Vac and dc" (val="110÷130 Vac and dc", unit="V", norm=110 v)` |
| 1 | `voltage_rating | gt="220÷240 Vac" (norm=220) | pred_raw="220÷240 Vac" (val="220÷240 Vac", unit="V", norm=220 v)` |
| 1 | `voltage_rating | gt="380÷415 Vac" (norm=380) | pred_raw="380÷415 Vac" (val="380÷415 Vac", unit="V", norm=380 v)` |

## 6. Operating Condition Mismatch Samples (Key + Norm Value Matched, Condition Failed — Top 10)

| Count | Example |
| ---: | :--- |

## 7. Missed SKUs Summary (60 FN — Grouped by Page & Section)

| Page / Section | Missed Count | Sample SKUs |
| :--- | ---: | :--- |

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
  "productFamily": "EasyPact EZC100N",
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
      "rawValue": "1P 1t",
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
      "conditions": null,
      "conditionSignature": "",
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
      "value": "thermal magnetic",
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
