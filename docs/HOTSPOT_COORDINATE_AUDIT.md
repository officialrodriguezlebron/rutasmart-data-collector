# Hotspot naming: canonical stop coordinate audit

**Date:** 2026-11-29

**Branch:** `feat/canonical-hotspot-naming`, cut from production `1bb8a8a`. Not committed, not deployed.

**Purpose:** decide which canonical stop coordinates may name a Demand Hotspot. Only **verified** coordinates may, and this audit checks each of them independently.

## 1. Scope and result

The registry is `tools/geocoder/canonical_stops.csv`: 90 physical stops. The app reads a byte-identical copy, `rutasmart-backend/app/data/canonical_stops.csv`.

| Status | Records | Coordinate in registry | Can name a hotspot |
|---|---:|---:|---|
| VERIFIED | 28 | 28 | 25 (3 excluded by this audit) |
| REVIEW | 40 | 0 | never |
| REJECTED | 11 | 0 | never |
| UNRESOLVED | 11 | 0 | never |

**The 62 non-verified records** carry no coordinate in the registry. The 40 REVIEW candidate pins exist only in `tools/geocoder/manual_review_queue.csv`, which the app never reads. The matcher also rejects any status other than VERIFIED, so a candidate pin cannot become a name even if one were added later.

**Audit of the 28 VERIFIED coordinates:**

| Result | Count | Effect on naming |
|---|---:|---|
| Independently confirmed | 25 | eligible: the only stops that can name a hotspot |
| Not independently confirmed (no contradiction found) | 2 | **excluded**: names require independent confirmation; **not** upgraded |
| Discrepancy | 1 | **excluded** |

All three exclusions are listed with their evidence in `app/data/canonical_stop_exclusions.json`. Their registry rows (status, coordinates, evidence) are unchanged.

No coordinate was moved, corrected or invented.

## 2. Method

Every check was recomputed from raw inputs. None of the registry pipeline's own numbers were reused.

1. **Validity and axis order.** Latitude must lie in 4–21° N and longitude in 116–127° E (the Philippines), and inside the corridor box 14.55–14.75 N, 120.95–121.05 E. A swapped pair fails both.
2. **Distance from the route.** This is the point-to-segment distance to the RutaSmart corridor polylines (`app/analytics/corridor.py`), measured to the stop's own direction. A BOTH stop is checked against both routes.
3. **Route order.** Each stop's field sequence number (`MR#n` / `RM#n`) is compared with its position along that direction's polyline. Any stop more than 100 m out of order is flagged.
4. **Duplicates.** Every pair of verified stops is compared; pairs within 40 m are flagged.
5. **Source pin.** The canonical coordinate is compared with the Google evidence it came from (`validation_report.csv`), and with the earlier research pin in `app/data/field_stops.json`.
6. **Independent reference: OpenStreetMap,** via the public Overpass API. OSM is a dataset separate from the Google Places evidence the registry was built from.
   - **Intersections:** the OSM node shared by both named streets.
   - **Landmarks:** the nearest OSM feature with the matching name, or with the matching feature type where it has no name.
   - **Thresholds:** a match is confirmed within 30 m for an intersection or 75 m for a landmark. A difference over 75 m, or streets that do not meet, is a discrepancy.

## 3. Findings per VERIFIED coordinate

**Off route** is the distance to the stop's own direction's polyline; for BOTH, it is MR / RM. **Earlier pin** is the distance to the old `field_stops.json` pin.

| Stop ID | Canonical name | Latitude, longitude | Source | Off route (m) | Earlier pin (m) | Independent check (OSM) | Result | Action |
|---|---|---|---|---:|---:|---|---|---|
| STOP-VAL-003 | MacArthur Highway / Del Pilar Intersection | 14.718373, 120.957225 | Derived intersection | 2 / 3 | 52 | MacArthur Hwy × M. H. del Pilar Rd node, 11 m | Confirmed | Keep |
| STOP-VAL-005 | Mercury Drug Store (Malanday) | 14.717484, 120.957072 | Google Places | 12 / 16 | 0 | "Mercury Drug", 24 m | Confirmed | Keep |
| STOP-VAL-006 | Marisyl School | 14.715033, 120.957724 | Google Places | 24 / 29 | 0 | "Marisyl School", 4 m | Confirmed | Keep |
| STOP-VAL-007 | MacArthur Highway / Santiago Road Interchange | 14.709210, 120.959853 | Derived intersection | 1 / 0 | 10 | MacArthur Hwy × T. Santiago St node, 3 m | Confirmed | Keep |
| STOP-VAL-009 | Dalandanan Fire Sub Station | 14.704246, 120.961319 | Google Places | 8 / 15 | 0 | unnamed `amenity=fire_station`, 7 m | Confirmed (by type) | Keep |
| STOP-VAL-015 | San Isidro Labrador Parish Church (Malinta) | 14.695253, 120.964777 | Google Places | 66 / 61 | 0 | "San Isidro Labrador Parish Church", 17 m | Confirmed | Keep; set back from road |
| STOP-VAL-017 | Malinta Elementary School | 14.691904, 120.965862 | Google Places | 78 | 0 | "Malinta Elementary School", 47 m | Confirmed | Keep; school grounds set back from road |
| STOP-VAL-020 | South Supermarket | 14.692861, 120.971207 | Google Places | 87 | 0 | "South Supermarket", 7 m | Confirmed | Keep; building 87 m off the road, so a road-side hotspot is at most "Near" |
| STOP-VAL-021 | Valenzuela City People's Park | 14.692137, 120.970164 | Google Places | 26 | 0 | "Valenzuela People's Park Fountain" (inside the park), 22 m | Confirmed | Keep |
| STOP-VAL-022 | Bureau of Telecom Training Institute | 14.690969, 120.973874 | Google Places | 48 / 44 | 0 | "Telecommunications Training Institute", 37 m | Confirmed | Keep |
| STOP-VAL-025 | MacArthur Highway / San Francisco Intersection | 14.687694, 120.975222 | Derived intersection | 1 / 3 | 0 | MacArthur Hwy × San Francisco St node, 2 m | Confirmed | Keep |
| STOP-VAL-029 | Bread of Life | 14.681535, 120.978816 | Google Places | 23 / 13 | 0 | none (nearest place of worship is a different church, 224 m) | **Not independently confirmed** | **Excluded from naming**; field check needed |
| STOP-VAL-030 | Our Lady of Fatima University College of Medicine | 14.677803, 120.980304 | Google Places | 15 / 14 | 10 | "Fatima University Medical Center" (same campus), 33 m | Confirmed | Keep |
| STOP-VAL-031 | Bearsea Auto Supply | 14.675256, 120.981352 | Google Places | 22 / 16 | 0 | "Bearsea Auto Supply", 6 m | Confirmed | Keep |
| STOP-MAL-002 | CDC Manufacturing | 14.669652, 120.982412 | Google Places | 43 / 36 | 0 | none within 300 m | **Not independently confirmed** | **Excluded from naming**; field check needed |
| STOP-MAL-003 | MacArthur Highway / Del Monte Intersection | 14.667692, 120.982396 | Derived intersection | 7 / 0 | **91** | MacArthur Hwy × Del Monte St node, 2 m | Confirmed | Keep; the old pin was 91 m off |
| STOP-MAL-006 | MacArthur Highway / Lanzones Intersection | 14.661727, 120.984084 | Derived intersection | 1 / 9 | 30 | MacArthur Hwy × Lanzones Rd node, 2 m | Confirmed | Keep |
| STOP-CAL-001 | Floresco North Mortuary | 14.660279, 120.983876 | Google Places | 15 / 25 | 0 | "Floresco North Mortuary Services", 10 m | Confirmed | Keep |
| STOP-CAL-004 | Hypermarket Monumento | 14.657593, 120.983663 | Google Places | 10 | 0 | "SM Hypermarket", 9 m | Confirmed | Keep |
| STOP-CAL-021 | Baliwag Transit Bus Station | 14.639952, 120.983253 | Google Places | 2 / 11 | 6 | "Baliwag Transit - Caloocan Terminal", 33 m | Confirmed | Keep |
| STOP-MNL-001 | Rizal Avenue / Mt. Samat Intersection | 14.631094, 120.981146 | Derived intersection | 1 | 33 | Rizal Ave × Samat St node, 6 m | Confirmed | Keep |
| STOP-MNL-002 | Rizal Avenue / Aurora Blvd Intersection | 14.629005, 120.982967 | Derived intersection | 4 | – | Rizal Ave × Aurora Blvd node, 6 m | Confirmed | Keep |
| STOP-MNL-006 | T Bugallon Street / Cavite Intersection | 14.624304, 120.981062 | Derived intersection | 2 | – | Bugallon St × Cavite St node, 4 m | Confirmed | Keep |
| STOP-MNL-013 | Quiricada / Felix Huertas Intersection | 14.613037, 120.984357 | Derived intersection | 3 | **94** | Quiricada St × Felix Huertas St node, 10 m | Confirmed | Keep; the old pin was 94 m off |
| STOP-MNL-015 | Oroquieta / Bambang Intersection | 14.610966, 120.983313 | Derived intersection | **99** / 1 | **89** | Oroquieta St × Bambang St node, 2 m | Confirmed | Keep; see section 4 (directional offset) |
| STOP-MNL-017 | Lope De Vega / Oroquieta Intersection | 14.606494, 120.982969 | Derived intersection | 2 | **101** | Oroquieta St × Lope de Vega St node, 2 m | Confirmed | Keep; the old pin was 101 m off |
| STOP-MNL-020 | Quezon Blvd. / P. Paredes Intersection | 14.607230, 120.985889 | Derived intersection (MEDIUM) | 5 | – | on P. Paredes St (3 m), but **292 m** from the nearest Quezon Blvd segment; the streets do not cross within 300 m | **Discrepancy** | **Excluded from naming**; field or manual check needed |
| STOP-MNL-022 | Recto LRT | 14.603490, 120.983550 | Google Places | 55 / 67 | 51 | Manila LRT "Recto" station, 19 m | Confirmed | Keep |

**Checks that found nothing:**
- **Validity, axis order and area:** all 28 pass.
- **Route order:** no stop more than 100 m out of sequence in either direction.
- **Duplicates:** no two verified stops within 40 m of each other. The matcher also collapses any eligible records within 15 m into one candidate, so a duplicate could never create a self-tie.
- **Source pins:** every canonical coordinate equals its Google source pin (0 m).

## 4. Notes on direction-specific records

**One record per physical place.** Places seen in both directions have a single BOTH record. The per-direction sightings are kept in `directional_observations`.

**Directional records.** Ten verified records are tied to one direction because only that direction reported them: VAL-017, VAL-021, CAL-004, MNL-006, MNL-013 and MNL-020 (Malanday → Recto), and VAL-020, MNL-001, MNL-002 and MNL-017 (Recto → Malanday). A hotspot is never named from the opposite direction's stops. A selection that mixes both directions is named only from BOTH stops.

**STOP-MNL-015 (Oroquieta / Bambang)** is recorded in both directions (MR#73, RM#5). The intersection itself is confirmed to within 2 m, and the Recto → Malanday route passes through it (1 m). The Malanday → Recto polyline, however, runs about 99 m away on a parallel street.

Because of the distance bands, a Malanday → Recto hotspot on its own route can be at most "Near Oroquieta / Bambang Intersection", never the plain name. That is the honest result, and no change is made.

## 5. Why this fixes the old labels

The old path, `app/analytics/field_stop_match.py`, matched against `app/data/field_stops.json`. That file has 125 eligible direction-specific pins built from unreviewed Google results.

**Inaccurate pins.** For the intersections above (MAL-003, MNL-013, MNL-015, MNL-017), those pins sat 89–101 m from where OpenStreetMap independently places the actual crossing. A hotspot right at the junction therefore measured about 90 m away and came out as "needs review", or as unmatched.

**Unreviewed names.** The old file also asserted names the canonical review never verified. Examples include "Karuhatan Public Market", "SM Center Valenzuela", "Asia Trust Bank", "Isetann" and "LRT Papa Station".

## 6. Why each remaining hotspot is unnamed

The old label "Detected hotspot · No nearby field stop identified" no longer exists. Every hotspot is now NAMED, NEAR, or "Unnamed demand hotspot".

To separate data problems from genuinely unnamed places, every UNNAMED hotspot was classified by what lies within 150 m of it.

- **Data:** the real-coordinates fixture (35,326 real corridor coordinates, 11 recording sessions) run through the actual `/analytics/merged/run-all` handler per direction.
- **Script:** read-only, `scratchpad/audit/diagnose_unnamed.py`.
- **Scope:** production hotspots could not be inspected (no admin access), but the fixture uses the same real coordinates.

| Cause | Malanday → Recto | Recto → Malanday | Type |
|---|---:|---:|---|
| **Excluded stop within 150 m** | 1 (hotspot 16: STOP-MNL-020, 36 m) | 1 (hotspot 5: STOP-MAL-002, 6 m) | data: unconfirmed or discrepant coordinate |
| **Eligible stop recorded only for the other direction** | 0 | 2 (hotspot 3: STOP-CAL-004, 90 m; hotspot 7: STOP-VAL-017, 137 m) | direction applicability |
| **REVIEW stop's unverified candidate pin within 150 m** | 13 | 6 | verification gap |
| **Nothing in the registry within 150 m** | 9 | 6 | genuinely unnamed demand hotspot |
| **Total unnamed** | 23 of 33 | 15 of 21 | |

**Direction applicability.** Both of those stops are more than 75 m away, so even an opposite-direction match would give only "Near".

**Verification gap.** Some REVIEW candidate pins sit within 10 m of a hotspot: STOP-VAL-014 (9 m) and STOP-CAL-009 (10 m). Verifying the REVIEW stops is the main way to name more hotspots. None of these pins is used for naming.

**No unnamed hotspot is caused by a bad coordinate among the 25 eligible stops.** Their distance to the nearest hotspot centroid ranges from 11 m to over 800 m. That spread reflects where demand clusters form, not coordinate error: section 3 shows every eligible coordinate within 47 m of its independent OpenStreetMap reference.

### Coordinates that remain questionable

| Stop ID | Current coordinate | Evidence | Expected / observed | Discrepancy | Confidence | Recommended action |
|---|---|---|---|---|---|---|
| STOP-MNL-020 | 14.607230, 120.985889 | OSM: on P. Paredes St (3 m); nearest Quezon Blvd segment 292 m; streets do not cross within 300 m | The named junction is not at this point | ~290 m from the named road | High that the coordinate does not match its name | Field or manual check; keep excluded |
| STOP-MAL-002 | 14.669652, 120.982412 | No OSM feature within 300 m. A Recto → Malanday hotspot lies 6 m away, which is consistent with a real stop but is not an independent check of the name | Unconfirmed | n/a | Low–medium | Field check; keep excluded until confirmed |
| STOP-VAL-029 | 14.681535, 120.978816 | No OSM feature named "Bread of Life"; the nearest place of worship is a different church, 224 m away | Unconfirmed | n/a | Low | Field check; keep excluded until confirmed |

None of these coordinates was moved, and no hotspot centroid was changed.

## 7. Same physical place, opposite directions

**No new entity or schema is needed.**
- The registry already has exactly one row per physical place: `canonical_stop_id` is unique.
- All 57 BOTH rows carry sightings from both directions (`directional_observations`, e.g. `MR#28 RM#44`).
- Same-place records from opposite directions were merged when the registry was built (STOP-VAL-030 = U028 + U089).
- Hotspots are computed per request and never stored.

`canonical_stop_id` is therefore the physical location identity.

**How identity is attached.** A NAMED hotspot (within 75 m, not tied, not contested) carries `physical_location_id = canonical_stop_id` in its `canonical_stop_match`. An opposite-direction hotspot NAMED after the same stop carries the same id. Both remain separate records, each with its own:
- cluster id and centroid
- point count
- occupancy, load factor, tier and period
- timestamps

Nothing is merged across directions, and DBSCAN still runs per selection exactly as before.

**Identity is never inferred from:**
- **proximity alone:** two unnamed hotspots near each other get none
- **"Near":** NEAR hotspots get none
- **ties or contested names**
- **a directional stop matched from the opposite direction**

**On this data**, five opposite-direction hotspot pairs sit within 75 m of each other. None shares a NAMED verified stop:
- in each pair, both hotspots are unnamed or one is "Near";
- two pairs have the same REVIEW candidate within 150 m of both hotspots (STOP-VAL-027 and STOP-VAL-014).

Verifying those stops is what would give each pair a shared identity. No identity was invented for them.

## 8. Recommended follow-up (not done here)

1. **STOP-MNL-020:** check the junction in the field, or by hand. If a correct coordinate is recorded as MANUALLY_VERIFIED, remove the exclusion entry.
2. **STOP-VAL-029 and STOP-MAL-002:** confirm in the field. Once a stop is confirmed, remove its entry from `canonical_stop_exclusions.json`. No code change is needed.
3. **The 40 REVIEW stops:** work through `manual_review_queue.csv`. Each one confirmed becomes eligible automatically once the registry row is VERIFIED.
