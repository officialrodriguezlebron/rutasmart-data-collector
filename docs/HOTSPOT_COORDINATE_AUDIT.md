# Hotspot naming: canonical stop coordinate audit

**Date:** 2026-11-29

**Branch:** `feat/canonical-hotspot-naming`, cut from production `1bb8a8a`. Not committed, not deployed.

**Purpose:** decide which canonical stop coordinates may name a Demand Hotspot. Only **verified** coordinates may, and this audit checks each of them independently.

> **Status update (2026-11-29, later the same day).** Sections 1–8 record the first audit as it was made and are kept unchanged.
>
> A full audit of all 154 inventory entries followed (section 9). It led to approved changes:
> - **20 promotions**
> - **2 coordinate corrections**
> - **3 deferred corrections**
>
> The eligible set is now **47** stops, no longer 25. The three exclusions stand.
>
> **Google verification (section 10):** STOP-MAL-004 and STOP-CAL-008 added, STOP-CAL-005 recorded as an alias. Eligible stops: **49**.
>
> **Evidence-derived corrections (section 11):** STOP-QC-003, STOP-CAL-019 and STOP-MNL-019 registered at their route crossings. Eligible stops: **52**.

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

## 9. Full inventory audit and approved registry changes

**Scope.** The audit covered all 154 source entries of the stop inventory: the 150 geocoder input lines plus 4 map-interface fragments.

**Method.** All checks ran offline from the following evidence:
- an OpenStreetMap snapshot of everything within 400 m of both route polylines;
- the existing Google pins;
- the field-note order;
- the real-coordinates hotspot fixture run through the production endpoint.

**Intersection rule.** An intersection counts as confirmed only where the two named roads actually meet in OpenStreetMap: a shared node, or carriageways within 15 m.

**Chain stores.** Chain names (McDonald's, Jollibee, BDO and so on) were never confirmed from a distant branch.

### 9.1 Completeness

```text
154 source entries
=  80 unique physical locations
+  61 duplicates/aliases   (60 repeat entries + 1 alias: Araneta Square = Araneta Square Mall)
+   4 non-location artifacts ("© OpenStreetMap contributors", "Station", "Pick-up", "Drop-off": map-interface text, never geocoded)
+   9 unresolved          (road names with no single point)
= 154
```

### 9.2 Approved promotions (20): REVIEW → VERIFIED

**Evidence standard.** The same as the original verified set:
- the Google pin and an independent OpenStreetMap feature or crossing agree;
- the place lies on its route;
- it is consistent with the field-note order.

**Coordinate.** Each record keeps the audited Google pin.

**Recorded as.** `coordinate_source = MANUALLY_VERIFIED`, the registry's term for a hand-confirmed pin.
- **Confidence:** `HIGH` where the pin and OpenStreetMap agree within 30 m, `MEDIUM` otherwise.
- **Notes:** each row's notes state that this is map verification, not field verification.

| Stop | Name | Direction | Pin ↔ OSM | From route | OSM evidence |
|---|---|---|---:|---:|---|
| STOP-VAL-018 | MacArthur Highway / Maysan Road Intersection | BOTH | 7 m | 1 m | MacArthur Highway × Maysan Road (shared node) |
| STOP-VAL-027 | MacArthur Highway / Cayetano Intersection | BOTH | 4 m | 1 m | MacArthur Highway × Cayetano Street (shared node) |
| STOP-CAL-011 | Rizal Ave. / 8th Ave. West Intersection | BOTH | 3 m | 9 m | Rizal Avenue Extension × 8th Avenue (shared node) |
| STOP-CAL-025 | Rizal Avenue / Jose Abad Santos Avenue Interchange | BOTH | 25 m | 8 m | Rizal Avenue × Abad Santos Avenue (shared node) |
| STOP-MNL-004 | Jose Abad Santos Avenue / Morong Intersection | MALANDAY-RECTO | 5 m | 23 m | Abad Santos Avenue × Morong Street (shared node) |
| STOP-MNL-005 | Jose Abad Santos Avenue / Corregidor Intersection | MALANDAY-RECTO | 4 m | 3 m | Abad Santos Avenue × Corregidor Street (shared node) |
| STOP-MNL-007 | T. Mapua / Laguna Intersection | MALANDAY-RECTO | 3 m | 2 m | T. Mapua Street × Laguna Street (shared node) |
| STOP-MNL-012 | San Lazaro / Oroquieta Intersection | BOTH | 2 m | 3 m | San Lazaro Street × Oroquieta Street (shared node) |
| STOP-MNL-014 | Oroquieta / Alvarez Intersection | BOTH | 2 m | 1 m | Oroquieta Street × Alvarez Street (shared node) |
| STOP-MNL-016 | Oroquieta / Mayhaligue Intersection | BOTH | 1 m | 10 m | Oroquieta Street × Mayhaligue Street (shared node) |
| STOP-VAL-016 | Jollibee (Malinta) | BOTH | 8 m | 30 m | node 4080969239 'Jollibee' {'amenity': 'fast_food'} |
| STOP-VAL-019 | Flying V Gas | RECTO-MALANDAY | 4 m | 16 m | way 288279051 'Flying V' {'amenity': 'fuel'} |
| STOP-VAL-023 | Karuhatan Public Market | BOTH | 44 m | 41 m | node 597749863 'Karuhatan Public Market' {'amenity': 'marketplace'} |
| STOP-VAL-026 | SM Center Valenzuela | BOTH | 40 m | 29 m | node 11268944565 'Cyberzone - SM City Valenzuela' {'shop': 'outpost'} |
| STOP-VAL-028 | Novo Dep. Store | BOTH | 2 m | 15 m | node 2854408466 'Novo' {'shop': 'department_store'} |
| STOP-MAL-001 | Calalang General Hospital | BOTH | 24 m | 49 m | way 134643140 'Calalang General Hospital' {'amenity': 'hospital'} |
| STOP-MAL-005 | Potrero Heights Elementary School | BOTH | 61 m | 84 m | node 8204171634 'Potrero' {} |
| STOP-CAL-003 | Bonifacio Market | BOTH | 34 m | 51 m | way 114098674 'Bonifacio Market' {'amenity': 'marketplace'} |
| STOP-CAL-006 | Araneta Square Mall | BOTH | 54 m | 33 m | way 114098682 'Araneta Square Mall' {'shop': 'mall'} |
| STOP-MNL-021 | Isetann | MALANDAY-RECTO | 44 m | 50 m | node 1976469675 'Isetann Cinerama Recto' {'shop': 'mall'} |

### 9.3 Approved coordinate corrections (2)

Both records were REJECTED (wrong Google results) and are now VERIFIED with the approved coordinate, `MANUALLY_VERIFIED`, `HIGH`. The original evidence is kept in the row's notes.

| Stop | Name | Previous coordinate | Approved coordinate | Evidence |
|---|---|---|---|---|
| STOP-CAL-023 | LRT Papa Station | Google result 2,057 m away | 14.636014, 120.982279 | OpenStreetMap's only "R. Papa" LRT station; 2 m from the route |
| STOP-CAL-012 | Rizal Ave. / 7th Ave. West | Google result 12.5 km away | 14.647365, 120.983715 | the only OpenStreetMap crossing; 8 m from the route; in field order |

This is map verification, not field verification.

### 9.4 Deferred corrections: PROPOSED_REVIEW (not applied)

These rows are unchanged in the registry. They have no coordinate and are not eligible.

| Stop | Name | Proposed coordinate | Why deferred |
|---|---|---|---|
| STOP-MAL-004 | Malabon City / Victoneta Avenue | 14.665623, 120.984195 | MEDIUM: reads the field note as MacArthur × Victoneta |
| STOP-QC-002 | Light Rail Transit Line / Bulacan | 14.626746, 120.983068 | MEDIUM: interpretation (Rizal Ave × Bulacan St under the LRT) |
| STOP-QC-005 | Jose Abad Santos / T. Bugallon | 14.626909, 120.978543 | MEDIUM: the one-way carriageways come within 29 m, but there is no shared node |

### 9.5 Remaining exclusions (unchanged)

STOP-MNL-020 Quezon Blvd / P. Paredes, STOP-MAL-002 CDC Manufacturing and STOP-VAL-029 Bread of Life remain VERIFIED rows listed in `canonical_stop_exclusions.json`. They are not eligible.

The full audit re-confirmed each verdict:
- **STOP-MNL-020:** the named roads never meet near the route.
- **STOP-MAL-002 and STOP-VAL-029:** still no independent evidence.

### 9.6 Remaining incorrect and unresolved records (evidence preserved, nothing invented)

| Stop | Name | Status | Evidence |
|---|---|---|---|
| STOP-VAL-014 | MacArthur Highway / San Miguel Interchange | INCORRECT | the pin is at MacArthur × Balubaran St; no "San Miguel" street comes within 282 m of MacArthur |
| STOP-CAL-010 | Rizal Avenue / Asistio | INCORRECT | the pin is at Rizal Ave × 11th Avenue; Asistio Street never comes within 226 m of Rizal Ave |
| STOP-CAL-022 | Rizal Avenue / Road 1 | INCORRECT | the only coordinate is a wrong Google result; the only "Road 1" in OSM is about 5 km away |
| STOP-VAL-024 | Macro LPG | INCORRECT | the only coordinate is 580 m off the route |
| STOP-VAL-002 | MacArthur Highway / E. Pantaleon | REVIEW | the only OSM crossing contradicts the field order by about 235 m |
| STOP-CAL-009 | McDonald's | REVIEW | chain store; the nearest OSM branch is 752 m from the pin |
| STOP-CAL-005 | Araneta Square | ALIAS of STOP-CAL-006 | OpenStreetMap has one Araneta Square Mall; it stays REVIEW in the registry |

Nine road-only records stay UNRESOLVED: 3rd Avenue West, Rizal Avenue, Cavite, Jose Abad Santos Avenue, T. Bugallon Street, Camarines, Felix Huertas, Oroquieta, Sulu.

Four records are OUTSIDE_CORRIDOR (151–376 m off the route): Santos Encarnacion Elementary School, Iglesia Ni Cristo, General Rosendo Simon / Calle Uno, and P. Sevilla / 2nd Avenue West.

### 9.7 Effect on the hotspots (actual matcher, same fixture, same thresholds)

| | Named | Near | Unnamed |
|---|---:|---:|---:|
| Before | 9 | 7 | 38 |
| After | 15 | 16 | 23 |

Every cluster's id, centroid, point count, occupancy, load factor, tier, period, velocity and type is identical to production `1bb8a8a`. Only the label fields changed.

The audit predicted 22 unnamed; the actual result is 23. The difference is Malanday → Recto hotspot #9, which stays unnamed because the Victoneta correction is deferred.

| Hotspot | Before | After | Stop | Distance | physical_location_id |
|---|---|---|---|---:|---|
| Malanday → Recto #2 | Unnamed demand hotspot | Near Jollibee (Malinta) | STOP-VAL-016 | 109.0 m | — |
| Malanday → Recto #4 | Unnamed demand hotspot | Near Karuhatan Public Market | STOP-VAL-023 | 99.5 m | — |
| Malanday → Recto #5 | Unnamed demand hotspot | Near MacArthur Highway / Cayetano Intersection | STOP-VAL-027 | 72.5 m | — |
| Malanday → Recto #7 | Unnamed demand hotspot | Calalang General Hospital | STOP-MAL-001 | 44.7 m | STOP-MAL-001 |
| Malanday → Recto #10 | Unnamed demand hotspot | Potrero Heights Elementary School | STOP-MAL-005 | 72.0 m | STOP-MAL-005 |
| Malanday → Recto #12 | Unnamed demand hotspot | Near Rizal Ave. / 7th Ave. West Intersection | STOP-CAL-012 | 139.3 m | — |
| Malanday → Recto #13 | Unnamed demand hotspot | Rizal Avenue / Jose Abad Santos Avenue Interchange | STOP-CAL-025 | 73.7 m | STOP-CAL-025 |
| Malanday → Recto #17 | Recto LRT | Near Recto LRT | STOP-MNL-022 | 62.3 m | — |
| Malanday → Recto #23 | Unnamed demand hotspot | LRT Papa Station | STOP-CAL-023 | 37.5 m | STOP-CAL-023 |
| Malanday → Recto #25 | Unnamed demand hotspot | Near T. Mapua / Laguna Intersection | STOP-MNL-007 | 116.7 m | — |
| Malanday → Recto #30 | Unnamed demand hotspot | Near Oroquieta / Mayhaligue Intersection | STOP-MNL-016 | 144.7 m | — |
| Malanday → Recto #32 | Unnamed demand hotspot | Near Novo Dep. Store | STOP-VAL-028 | 99.5 m | — |
| Recto → Malanday #3 | Unnamed demand hotspot | Araneta Square Mall | STOP-CAL-006 | 54.8 m | STOP-CAL-006 |
| Recto → Malanday #6 | Unnamed demand hotspot | MacArthur Highway / Cayetano Intersection | STOP-VAL-027 | 59.8 m | STOP-VAL-027 |
| Recto → Malanday #7 | Unnamed demand hotspot | Near MacArthur Highway / Maysan Road Intersection | STOP-VAL-018 | 76.0 m | — |
| Recto → Malanday #13 | Unnamed demand hotspot | Rizal Ave. / 7th Ave. West Intersection | STOP-CAL-012 | 8.4 m | STOP-CAL-012 |

**Two NEAR results come from the existing tie rule. In each case two verified stops are effectively equally close:**
- Malanday → Recto #5: Cayetano 72 m, SM Center Valenzuela 73 m.
- Malanday → Recto #17: Recto LRT 62 m, Isetann 71 m.

Neither hotspot claims to be either place, so neither carries a `physical_location_id`.

**Cross-direction:** no shared `physical_location_id` yet. The closest pair is Malanday → Recto #5 and Recto → Malanday #6, 14 m apart: Recto → Malanday #6 is NAMED Cayetano, but Malanday → Recto #5 is tied between Cayetano and SM Center. Every other opposite-direction pair within 75 m is unnamed on both sides.

**The remaining 23 unnamed hotspots:**
- Some are genuinely unnamed: no verified place within 150 m.
- The rest sit by places that are still REVIEW, incorrect, deferred or excluded.

They are reported honestly as "Unnamed demand hotspot", and nothing was invented for them.

## 10. Google verification (2026-11-29)

**APIs.** No live Google call was possible: no `GOOGLE_MAPS_API_KEY` is configured in the project or the environment. The evidence is therefore Google's own responses from the existing integration's earlier runs:
- `tools/geocoder/.cache/geocode_cache.json`: Places API v1 Text Search, 90 queries, up to 5 candidates each, with `placeId`, location, `types` and `granularity`;
- `research/field_stops/out/google_results.json`: Places Text Search, several query attempts per place.

Together these give 316 distinct Google candidates, covering 88 of the 90 records. Every candidate's granularity is `PLACE`.

**Missing capability.** The following need a configured key and were not used:
- the Geocoding API;
- Place Details;
- entrance and navigation points;
- any new query, such as Rizal Ave & Cavite St, Datamex, school gates or the 5th Avenue LRT.

**No other provider was substituted.** OpenStreetMap is used, as before, only as the independent cross-check.

### 10.1 Classification of all 90 records

| Class | Records |
|---|---|
| GOOGLE_CONFIRMED (47) | VAL-003, VAL-005, VAL-006, VAL-007, VAL-009, VAL-015, VAL-016, VAL-017, VAL-018, VAL-019, VAL-020, VAL-021, VAL-022, VAL-023, VAL-025, VAL-026, VAL-027, VAL-028, VAL-030, VAL-031, MAL-001, MAL-003, MAL-004, MAL-005, MAL-006, CAL-001, CAL-003, CAL-004, CAL-006, CAL-008, CAL-011, CAL-021, CAL-025, MNL-001, MNL-002, MNL-004, MNL-005, MNL-006, MNL-007, MNL-012, MNL-013, MNL-014, MNL-015, MNL-016, MNL-017, MNL-021, MNL-022 |
| GOOGLE_CONFLICT (12) | VAL-004, VAL-010, VAL-014, CAL-009, CAL-010, CAL-012, CAL-020, CAL-022, CAL-023, QC-002, QC-005, MNL-020 |
| GOOGLE_PARTIAL_MATCH (13) | CAL-017, CAL-019, QC-001, QC-003, MNL-003, QC-004, QC-006, MNL-008, MNL-009, MNL-010, MNL-011, MNL-018, MNL-019 |
| GOOGLE_APPROXIMATE (1) | VAL-024 |
| GOOGLE_NOT_FOUND (2) | VAL-002, CAL-014 |
| NEEDS_FIELD_CONFIRMATION (14) | VAL-001, VAL-008, VAL-011, VAL-012, VAL-013, VAL-029, MAL-002, CAL-002, CAL-007, CAL-013, CAL-015, CAL-016, CAL-018, CAL-024 |
| DUPLICATE_ALIAS (1) | CAL-005 |

**GOOGLE_CONFIRMED.** For these records:
- the coordinate is Google's own place or intersection result (recorded in `place_id` and `google_name`);
- the independent OpenStreetMap feature or crossing agrees.

**GOOGLE_CONFLICT on CAL-012 and CAL-023.** Google's result was the wrong place. Their coordinates were corrected from OpenStreetMap in PR #8.

No record was classified GOOGLE_CONFIRMED_ENTRANCE: the cached responses carry no entrance or navigation points.

### 10.2 Changes applied

| Stop | Change | Coordinate | Google evidence |
|---|---|---|---|
| STOP-MAL-004 Malabon City / Victoneta Avenue | UNRESOLVED → VERIFIED (was deferred, PROPOSED_REVIEW) | 14.665623, 120.984195 (the OSM MacArthur × Victoneta crossing, 1 m from the route) | Google's result for the field query includes 'Victoneta Avenue' (4 Victoneta Ave; `ChIJGdNx5ia0lzMRsjIV7wuWrYs`) 16 m away. The earlier selected result was 901 m away and wrong. |
| STOP-CAL-008 Ever Gotesco Grand Central | REVIEW → VERIFIED, renamed **SM City Grand Central** (field_name kept) | 14.654820, 120.984126 (Google's pin, 18 m from the route) | Google's top result for the field query is 'SM City Grand Central' (`shopping_mall`, `ChIJFVTb9US1lzMRg1-iYFlUdiw`). A shop's address reads 'Ever Gotesco Corporate Center Building 2 … SM City Grand Central'. OSM mall way/48173643 is 79 m away (centre of a large building). Confidence MEDIUM: the boarding point along the frontage is not established. |
| STOP-CAL-005 Araneta Square | REVIEW → REJECTED as an alias of STOP-CAL-006 | none | Google holds several premise records for one mall (`ChIJ21yJ_…`, `ChIJJ7bs2y…`); OSM has a single Araneta Square Mall. |

No other coordinate changed. In the review queue, CAL-008 moved OPEN → VERIFIED and CAL-005 OPEN → REJECTED.

### 10.3 Still unresolved, and what is missing

| Record(s) | Google evidence | Missing evidence |
|---|---|---|
| QC-002 LRT Line / Bulacan | Google returns Blumentritt, 465 m from the OSM proposal | which LRT-side point the field note means (Bulacan St, or the Blumentritt station) |
| QC-005 Jose Abad Santos / T. Bugallon | Google returns streets in Quezon City | confirmation of the Tondo junction (the OSM near-miss is 29 m) |
| MNL-020 Quezon Blvd / P. Paredes (excluded) | Google's intersection point conflicts with OSM | whether the stop is the Lerma × Mendoza × Quezon Blvd junction, about 270 m away |
| MAL-002 CDC Manufacturing, VAL-029 Bread of Life (excluded) | the Google place sits at the pin | an independent or field confirmation |
| QC-003 Cavite, MNL-019 Sulu, CAL-019 3rd Avenue | Google returns the road, or another junction | field confirmation that the stop is the single crossing with the route found in OSM |
| QC-001, QC-004, QC-006, MNL-011, MNL-018 (road names along the route) | the road only | which point along the road |
| MNL-010 Camarines | the road only; it never touches the route | what the field note refers to |
| MNL-007 / MNL-008 Mapua | MNL-007 is confirmed (Google intersection + OSM). For MNL-008, Google returns Mapúa University in Intramuros | whether Tomas Mapua × Batangas is a real stop |
| VAL-014 "San Miguel Interchange" | Google returns 'dalandanan' (a locality) | what the place is called locally: the pin is the Balubaran St junction |
| MAL-005 Potrero Heights ES, VAL-030 Fatima | identity confirmed | the school gate; whether a hotspot by Datamex belongs to Fatima (Datamex was never queried) |
| CAL-016, CAL-018 (C-3 / 4th Ave × M. H. del Pilar) | the crossing is confirmed by Google intersection results | the crossings are 73–85 m off the route; the relation to the route is unknown |
| 5th Avenue LRT station, Lerma × Quezon Blvd | not queried | a Google lookup with a configured key, or field evidence |
| Remaining single-source and chain records | see 10.1 | field confirmation |

### 10.3a Effect on the hotspots (same matcher; analytics unchanged)

| Dataset | Before (PR #8) named/near/unnamed | After |
|---|---|---|
| endpoint order · MALANDAY-RECTO | 7 / 14 / 12 | 7 / 15 / 11 |
| page order · MALANDAY-RECTO | 7 / 13 / 13 | 7 / 14 / 12 |
| endpoint order · RECTO-MALANDAY | 8 / 2 / 11 | 9 / 2 / 10 |
| page order · RECTO-MALANDAY | 17 / 4 / 10 | 18 / 4 / 9 |

**Datasets.** Both are the real-coordinates fixture through the production endpoint; production hotspots were not accessible.
- **Endpoint order:** the trips in database insertion order.
- **Page order:** the order the Demand Hotspots page sends.

| Dataset | Hotspot | Before | After | Distance | physical_location_id |
|---|---|---|---|---:|---|
| endpoint order | Malanday → Recto #9 | Unnamed demand hotspot | Near Malabon City / Victoneta Avenue Intersection | 98.0 m | — |
| page order | Malanday → Recto #7 | Unnamed demand hotspot | Near Malabon City / Victoneta Avenue Intersection | 98.0 m | — |
| endpoint order | Recto → Malanday #15 | Unnamed demand hotspot | SM City Grand Central | 69.5 m | STOP-CAL-008 |
| page order | Recto → Malanday #14 | Unnamed demand hotspot | Malabon City / Victoneta Avenue Intersection | 24.2 m | STOP-MAL-004 |

Cross-direction identities in the page order are STOP-MAL-001 Calalang and STOP-MAL-003 Del Monte, both unchanged. The Victoneta pair is Malanday → Recto #7 "Near" (98 m) and Recto → Malanday #14 NAMED (24 m), so it does not share an identity.

## 11. Evidence-derived geolocation corrections (2026-11-29)

**Evidence used (offline, no live calls):**
- **OpenStreetMap snapshot:** road geometry, junction nodes and named places.
- **Cached Google Places results:** the same caches as section 10. There is still no Google API key, so no new Google request was made.
- **Field inventory order:** the MR#/RM# sequence numbers.
- **Route polylines:** `corridor.py`.
- **Fixture hotspot centroids:** used only to report effects. A coordinate was never moved toward a hotspot centroid.

**Method for road-only field entries.** A road-only entry, such as "Cavite", is a stop at the place where the jeepney route crosses that street. A crossing is accepted only when all four conditions hold:
1. **It is a real OSM junction.** Either the two named roads share a node, or one road's end lies within 8 m of the other road (this catches separately mapped one-way carriageways).
2. **It is on the route.** The junction lies at most 15 m from the route polyline in every direction the record serves.
3. **It is in field order.** Its position along the route falls between the record's VERIFIED neighbours, with a 150 m tolerance.
4. **It is unambiguous.** It is the only such crossing in that window.

Accepted records get `coordinate_source = MANUALLY_VERIFIED`, `coordinate_confidence = MEDIUM`, and a note saying this is map verification, not field verification. Stable ids, `field_name` and all earlier notes are kept; the new notes are appended.

### 11.1 New locations (UNRESOLVED → VERIFIED)

| Record | Field entry | Registered as | Coordinate | Route offset | Field-order window |
|---|---|---|---|---|---|
| STOP-QC-003 (RECTO-MALANDAY) | "Cavite, Quezon City" (RM#11) | Rizal Avenue / Cavite Street Intersection | 14.624251, 120.982942 | RM 6 m | between MNL-012 and MNL-002 ✔ |
| STOP-CAL-019 (BOTH) | "3th Avenue West, Caloocan City" (MR#52, RM#22) | Rizal Avenue Extension / 3rd Avenue Intersection | 14.641766, 120.983473 | MR 14 m, RM 2 m | between CAL-012 and CAL-021, both directions ✔ |
| STOP-MNL-019 (MALANDAY-RECTO) | "Sulu, City of Manila" (MR#76) | Fugoso Street / Sulu Street Intersection | 14.607613, 120.984414 | MR 2 m | between MNL-016 and MNL-021, before MR#77 ✔ |

Notes on these three:
- **Sulu:** Fugoso Street is the route road at the crossing. The other Sulu Street crossings in the window are 44–49 m off the route, on parallel streets.
- **3rd Avenue:** OSM's 3rd Avenue runs on both the west and the east side of Rizal Avenue Extension.
- **Cavite:** the junction lies in Manila. `city` keeps the field city, as for every other record, and `resolved_city` already says Manila.

### 11.2 Reviewed and kept (no coordinate or status change)

| Record | Finding | Decision |
|---|---|---|
| STOP-CAL-025 Rizal Ave / Jose Abad Santos Interchange | Two OSM junction clusters: the main crossing (14.631901, 120.980676; 15 nodes) 27.6 m from the registry point, and a ramp/carriageway cluster (14.632602, 120.980648; 5 nodes) 72.8 m away. The registry point is Google's intersection result, 8 m from the route. | **Kept.** It lies within the crossing's extent. Moving it to the second cluster would only fit it to a hotspot centroid. |
| STOP-MAL-005 Potrero Heights Elementary School | The OSM school polygon is the grounds. The registry point is the roadside frontage, 23 m from the route. | **Kept:** the stop is the roadside access, not the grounds centroid. |
| STOP-VAL-030 Our Lady of Fatima University | OSM shows the Fatima University Medical Center 33 m away, the university 65 m away and Datamex Computer College 128 m away. Google shows several OLFU places 0–28 m away. Datamex is not a field stop. | **Kept.** Datamex is not added; the field inventory has no such entry. |
| STOP-MNL-007 T. Mapua / Laguna | The OSM junction is 2.8 m away. | **Kept** (confirmed). |
| STOP-MNL-020 Quezon Blvd / P. Paredes | The coordinate is 3.1 m from the P. Paredes × Mendoza Blvd junction, not at Quezon Blvd. | **Stays excluded.** The exclusions file is unchanged. |

### 11.3 Identity finding, not promoted

**STOP-CAL-013 "Asia Trust Bank":**
- At the candidate pin, both Google (place `ChIJE91oPtS1lzMRXv_Z_ZqfKiU`, 0 m) and OSM (`node/13305195531`, 4 m) show **Asia United Bank**.
- The only Asiatrust Development Bank in the evidence is 667 m away and 621 m off the route.
- The field name most likely means Asia United Bank, but the names differ, the pin is 45 m from STOP-CAL-012, and nothing confirms it in the field.
- **Decision:** it stays REVIEW with no coordinate. The finding is in the notes and in the review queue.

### 11.4 Still unresolved, and why

| Record(s) | Reason |
|---|---|
| STOP-MNL-008 Tomas Mapua / Batangas, STOP-MNL-003 Oroquieta / Batangas | The snapshot has no road named Batangas. |
| STOP-QC-005 JAS / T. Bugallon | No junction under the strict rule (29 m gap between the mapped roads). Google evidence conflicts, so it stays deferred. |
| STOP-QC-002 Bulacan | Still deferred (section 10). |
| STOP-CAL-015 J. Teodoro / 5th Ave, CAL-016, CAL-017, CAL-018 | No route-adjacent crossing in the snapshot. The "5th Ave LRT station" is not a field inventory entry, so it is not added. |
| STOP-VAL-002 E. Pantaleon | OSM has only "G. Pantaleon Street", and it is outside the field-order window. |
| STOP-VAL-014 "San Miguel" Interchange | A MacArthur × Balubaran crossing is in the window, 9 m from a hotspot. Nothing named San Miguel exists in the snapshot or the Google evidence, so the name cannot be verified. |
| STOP-CAL-007 Monumento, CAL-009 McDonald's, CAL-020 BDO | **Monumento:** the OSM monument is 117 m from the pin. **McDonald's:** only one source. **BDO:** the Google pin is a wrong result; the OSM branch is 302 m away. |
| VAL-001/004/010/013, CAL-010/022, VAL-024 and the other single-source records | No new evidence beyond section 10. |

### 11.5 Effect on the hotspots (same matcher, thresholds and analytics)

| Dataset | Before named/near/unnamed | After |
|---|---|---|
| endpoint order · MALANDAY-RECTO (33) | 7 / 15 / 11 | 9 / 15 / 9 |
| page order · MALANDAY-RECTO (33) | 7 / 14 / 12 | 9 / 15 / 9 |
| endpoint order · RECTO-MALANDAY (21) | 9 / 2 / 10 | 10 / 2 / 9 |
| page order · RECTO-MALANDAY (31) | 18 / 4 / 9 | 19 / 4 / 8 |

| Dataset | Hotspot | Before | After | Distance | physical_location_id |
|---|---|---|---|---:|---|
| endpoint · MR | #16 | Unnamed | Near Fugoso Street / Sulu Street Intersection | 141.7 m | — |
| endpoint · MR | #21 | Unnamed | Rizal Avenue Extension / 3rd Avenue Intersection | 60.8 m | STOP-CAL-019 |
| endpoint · MR | #30 | Near Oroquieta / Mayhaligue (144.7 m) | Fugoso Street / Sulu Street Intersection | 36.6 m | STOP-MNL-019 |
| page · MR | #18 | Unnamed | Rizal Avenue Extension / 3rd Avenue Intersection | 60.8 m | STOP-CAL-019 |
| page · MR | #26 | Unnamed | Fugoso Street / Sulu Street Intersection | 29.8 m | STOP-MNL-019 |
| page · MR | #27 | Unnamed | Near Fugoso Street / Sulu Street Intersection | 146.2 m | — |
| endpoint · RM | #11 | Unnamed | Rizal Avenue Extension / 3rd Avenue Intersection | 10.4 m | STOP-CAL-019 |
| page · RM | #23 | Unnamed | Rizal Avenue / Cavite Street Intersection | 25.3 m | STOP-QC-003 |

What did not change:
- **Other hotspots:** three stay unnamed; only their reported nearest distance shrank (endpoint RM #12, page RM #2 and #25).
- **Clusters:** in all four runs every centroid, point count and demand tier is identical before and after.
- **Cross-direction identity:** the endpoint order now shares one physical location across directions: STOP-CAL-019, at Malanday → Recto #21 and Recto → Malanday #11.

No DBSCAN, threshold, matcher, route, analytics, schema, API or frontend change was made.


## 12. Every hotspot named, on every map (2026-11-30)

### 12.1 Root causes

| # | Defect | Effect |
|---|---|---|
| 1 | `/{trip_id}/dbscan`, `/dbscan-kalman` and `/wdbscan` never attached `canonical_stop_match`. | **Single Trip:** re-running DBSCAN or comparing algorithms showed every hotspot as unnamed, even next to a verified stop. |
| 2 | `/{trip_id}/run-all`, `/merged/run-all` and `/merged/compare` built clusters by hand and dropped `cluster_type` and `avg_velocity_ms`. | Every cluster arrived as `TRUE_STOP` at 0 m/s. Type counts and the trip map's label placement were wrong. |
| 3 | The trip map (`TripMap.jsx`) showed no hotspot name at all (only "C-id · type"). It also carried its own hard-coded list of 61 "field-verified ground truth" stops, rounded to about 100 m and including excluded and rejected records (Bread of Life, CDC, Quezon/P. Paredes, Tomas Mapua/Batangas). | Its stop layer contradicted the registry. |
| 4 | The trip map snapped every GPS log **and every DBSCAN centroid** onto the corridor polyline before drawing. | Recorded positions and hotspot coordinates were shown moved. |
| 5 | By Day and All Trips merged **both directions** into one clustering run, and By Day had no map. | Hotspots mixed both sides of the corridor. Only BOTH stops could name them, because a mixed selection has no direction. |
| 6 | A hotspot with no verified stop within 150 m was labelled "Unnamed demand hotspot". | There was no stable or geographic name for honest non-matches. |

**Checked and not defective:**
- Registry loading and lat/lon order: every VERIFIED row is in the corridor box, and there are no duplicate ids.
- Source/backend CSV parity: byte-identical.
- The Haversine (`corridor.haversine_m`), the bands, the tie, contest and duplicate rules, and direction eligibility.
- The Demand Hotspots data path.

**Tie rule:** every hotspot with an eligible stop within 75 m that is not NAMED is a tie, kept on purpose: Cayetano vs SM Center at 72.5 m, and Recto LRT vs Isetann at 62.3 m. There are no unexplained misses.

### 12.2 Changes

- **Naming hierarchy** (`canonical_stop_match.py`, the only matcher). `label_source` is new:

  | `label_source` | Label | When |
  |---|---|---|
  | `VERIFIED_STOP` | the verified stop's name | NAMED |
  | `NEAR_VERIFIED_STOP` | "Near <stop>" | NEAR, tied or contested |
  | `ROAD` | "Along <road>" | UNNAMED, but the centroid is certainly on one named road of the route |
  | `GENERIC` | "Demand hotspot at <lat>, <lon>" | UNNAMED otherwise. Stable, because it comes from the centroid only. |

  ROAD and GENERIC stay band UNNAMED, with no `canonical_stop_id` and no `physical_location_id`.

- **Route roads** (`route_roads.py` and `app/data/route_roads.json`):
  - The road a hotspot is on is read from a per-direction table of polyline stretches. `scripts/build_route_roads.py` generates the table from the OpenStreetMap snapshot (Overpass, OSM base 2026-11-29T10:10Z, ODbL).
  - **How the table is built:** the route is sampled every 5 m; each sample takes the nearest drivable named way within 12 m. A sample is left unnamed when a different road is within 3 m. Short runs are dropped, and the same road is joined across cross-street gaps of 80 m or less.
  - **When a road is returned:** only when the centroid is within 40 m of its direction's polyline, and at least 20 m inside one stretch. A hotspot at a change of road gets no road.
  - **Mixed selections:** both polylines must agree.

- **Endpoints:**
  - All nine cluster outputs go through `_cluster_to_dict` and `_attach_canonical_names`.
  - New read-only `GET /analytics/canonical-stops?direction=` returns the matcher's own candidate set: ADMIN-only, with no database access.

- **Frontend:**
  - `hotspotLabel(match, cluster)` formats all four sources and never returns blank. An older backend's payload falls back to the same centroid label.
  - Demand Hotspots, the Analytics Engine cards and the Stop Detection table (new Location column), and the trip map all call it.

- **Trip map:**
  - Each cluster tooltip shows the hotspot name.
  - Verified stops come from the registry endpoint, one marker per stop and only for the trip's direction. The callers pass the trip's recorded direction.
  - GPS and centroids are drawn as recorded.

- **By Day / All Trips:**
  - A direction selector (default Malanday → Recto); the merged run uses only that direction's trips.
  - A new "Day map" opens the trip map in whole-day mode: the merged run's own named clusters, one GPS path per trip, and no START/END pins.

**Unchanged:**
- DBSCAN parameters, filtering, centroids, occupancy, load factor, demand tiers, the bands and the tie rules.
- The registry, the exclusions and the Demand Hotspots basemap.

### 12.3 Hotspot labels on the real-coordinate fixture

| Dataset | Clusters | Verified stop | Near verified stop | Road | Generic | Blank |
|---|---:|---:|---:|---:|---:|---:|
| endpoint · Malanday → Recto | 33 | 9 | 15 | 4 | 5 | 0 |
| page · Malanday → Recto | 33 | 9 | 15 | 4 | 5 | 0 |
| endpoint · Recto → Malanday | 21 | 10 | 2 | 8 | 1 | 0 |
| page · Recto → Malanday | 31 | 19 | 4 | 8 | 0 | 0 |

**Why the remaining generic labels stay generic:**
- **Road changes:** T. Mapua → F. Yuseco at two hotspots, and the Mendoza Blvd / Recto end.
- **Ambiguous stretch:** the Rizal Avenue Extension stretch between about 10.35 and 10.76 km on Malanday → Recto, where another named road runs alongside.
- **Off the route:** one Recto → Malanday hotspot 149 m from the polyline.

No road is guessed in any of these cases.

### 12.4 Verified-stop geolocation (52 eligible)

- **Coordinates:** every VERIFIED record is valid, in lat/lon order and inside the corridor.
- **Intersections:** within 30 m of a route they serve.
- **Set-back landmarks:** within 100 m. The largest offsets are Karuhatan Public Market 88 m, South Supermarket 87 m and Malinta Elementary School 78 m; each is pinned on the building.
- **Far-side BOTH stops:** the four Oroquieta intersections (MNL-012/014/015/016) are recorded in both directions, but lie about 100 m from the Malanday → Recto polyline. As section 4 decided, they can only produce "Near" on that side; a regression test pins this.
- **Duplicates:** no two eligible records lie within the 15 m duplicate radius.


## 13. Map presentation and stop-zone names (2026-11-30)

This section is a visualisation pass. **Unchanged:** DBSCAN, centroids, cluster ids and counts, occupancy, load factor, tiers, the registry, the matcher thresholds and `physical_location_id`.

### 13.1 Stop-zone names come from the canonical matcher

The stop-zone endpoints named zones from `GROUND_TRUTH_STOPS`, the 70-stop **evaluation** ground truth, with their own bands. This produced labels such as "near Mercury Drug Malanday" and "New area near …": a second naming system, which disagreed with Demand Hotspots for the same place.

Every zone name now comes from `canonical_stop_match.name_hotspots()`, the same matcher, bands, tie and contest rules and road/generic fallbacks as every map. All zones of one direction are named together. This applies in:
- `GET /public/route/{id}/stop-zones` (passenger map);
- `GET /stop-zones/recommendations`;
- `GET /stop-zones/preview`;
- `GET /admin/route/{id}/published-stops?direction=`.

Each zone carries `name` and the full `canonical_stop_match`.

Action items cite a stop only when the matcher names the zone NAMED or NEAR. `nearest_gt_name` still reports the evaluation stop for the evaluation views.

Every analytical field of these responses is unchanged; `test_p1_equivalence.py` checks this against the pre-optimisation implementation.

### 13.2 Demand intensity (heat)

**Metric.** Occupancy (passengers on board), the quantity the load factor and the tiers are computed from. It is not raw GPS density.

**Trip / Day map** (`binnedDemandHeat`):
1. **Bin.** Readings are summed per bin of about one heat radius on the ground at the current zoom (15–400 m).
2. **Place.** Each bin sits at the occupancy-weighted mean of its own readings.
3. **Weight.** w = min(1, bin sum / P98(bin sums)), linear.

Without this, readings every 2–3 s overlapped into a single saturated band.

**Why P98.** On the real fixture trips, a P95 cap turned 44–63% of street-zoom bins warm. P98 keeps 2–24% of bins hot and 41–98% cool at zooms 12–17.

**Demand Hotspots.** One point per hotspot, w = min(1, mean occupancy × readings / P95), linear.

**Rendering.**
- leaflet.heat's zoom attenuation is off (the weights are already normalised).
- The heat draws above the recorded path and below the markers.
- The legend reads "Demand intensity", Low → High, and states the metric.
- **Two fixes:** the legend gradient no longer collapses to solid red (a numeric `1.0` key sorted first), and the heat canvas no longer paints over the markers.

### 13.3 Visual hierarchy

**Trip / Day map:**
- **On by default:** recorded path(s), demand heat, hotspots and verified stops.
- **Off by default:** the corridor reference line, GPS detail and bounds. GPS detail is evenly sampled to at most 2,000 readings on a canvas renderer.
- **Hotspot names:** a zoom-dependent budget of the strongest names, placed without overlap; the rest show on hover. Stop names appear from zoom 16.
- **Markers:** a hotspot fill shows its demand tier. The outline is solid when a verified stop names the hotspot, and dashed for road or generic hotspots. Verified stops are small white-ringed violet dots.
- **Selection:** one popup, with the rest of the map dimmed.
- **The map is now portalled** to `<body>` from the Analytics Engine; rendered inline, the admin shell covered its left edge.

**Demand Hotspots:**
- layer toggles for heat, hotspots and corridor;
- the same outline language;
- selection dimming;
- the shared legend.

**Stop Zones:**
- the zone name (the shared label) is the primary text, with a type chip (At / Near verified stop, Road hotspot, Demand hotspot), the direction and coordinates;
- the page is per direction (no merged "Both directions" run);
- the publish-preview maps name zones the same way and draw the registry stops instead of the hard-coded evaluation list.


## 14. Route-constrained display geometry and trip-aware demand heat (2026-11-30)

There are now two geometries, and they are never mixed:
- **Analytical:** the recorded GPS logs and the DBSCAN centroids. These are unchanged: logs, timestamps, the DBSCAN input, centroids, ids, counts, occupancy, load factor, tiers, the registry and `physical_location_id`.
- **Display:** what the map draws. It is produced by `app/analytics/route_display.py`, read-only and in memory; nothing is stored.

### 14.1 Why the heat was inaccurate

The heat summed occupancy over every GPS reading in a bin. On the fixture, that per-bin sum correlates **1.00** with the reading count. It therefore measured how long the jeep stayed and how often the phone logged, not passengers.

The fixture's occupancy is synthetic: it changes at every 3 s step, with a median |Δ| of 7. A boarding/alighting metric built on occupancy changes therefore cannot be validated on it, and it would itself depend on sampling.

### 14.2 The heat metric now

- **Per trip, per 50 m of its direction's route:** the mean occupancy of that trip's readings there. Each trip contributes one value, however many readings it logged. POOR-accuracy readings are excluded, as they are from DBSCAN.
- **Per segment:** the per-trip means and the trip count. The map averages over (trip, segment) pairs.
- **Correlation with reading count:** 0.01–0.04, against 1.00 before. Every segment is supported by 5–6 trips; none rests on a single trip.
- **Scale:** groups of about one heat radius at the current zoom, stretched linearly from P5 to P98 with a small floor. The legend prints the passenger values at both ends.
- **Placement:** heat points sit on the route itself (segment midpoints), with an 11 px radius, so the heat stays on the corridor.
- **Demand Hotspots** uses the same segments for exactly the trips its hotspots come from.

### 14.3 Display path (`GET /analytics/route-display`)

**Display route.** `app/data/route_display_geometry.json` comes from `scripts/build_route_display_geometry.py`, built from the OSM snapshot:
- each direction's analytical polyline is sampled every 5 m;
- each sample is moved onto the OSM centre-line of the route's own road for that stretch (names from `route_roads.json`), within 20 m;
- one-way carriageways are used only in the direction of travel.

The result: 99.4% (Malanday → Recto) and 100% (Recto → Malanday) of samples sit on the centre-line, and no vertex is more than 17 m from the analytical polyline. The analytical polyline had vertices up to 299 m apart, which cut corners.

**Matching** (each trip, in time order, on its own direction's route only):
- **Window:** the next reading is searched from 40 m behind to 25 m/s × elapsed + 30 m ahead.
- **No reversing:** the display never runs backwards.
- **Not snapped:** a reading more than 50 m off the route, or only explicable outside the window (a spike), is neither snapped nor drawn.
- **Breaks:** 3 or more such readings in a row, or a jump over 300 m, break the path and the route is re-acquired. No line is invented across a gap.
- **Drawing:** each unbroken run is drawn as the display route between its first and last position.

**Display path QA** (real-coordinate fixture, every trip):

| Direction | Moved: median | P75 | P95 | Max | Within 10 m | Within 25 m | Beyond 50 m | Unplaced | Pieces per trip |
|---|---|---|---|---|---|---|---|---|---|
| Malanday → Recto (6 trips) | 3.8–5.4 m | 6.7–10.5 m | 14.4–25.0 m | 61 m | 73–86% | 95–99% | ≤ 0.1% | 1.2–2.9% | 1–6 |
| Recto → Malanday (5 trips) | 3.7–5.2 m | 6.9–11.4 m | 17.6–26.6 m | 60 m | 71–84% | 94–97% | ≤ 0.7% | 2.0–3.8% | 3–14 |

- **Continuity:** the largest step within a piece is about 105 m (3 s windows), with no backward steps.
- **Median move:** the recorded traces sit 3–10 m from the OSM centre-line, which accounts for it.

### 14.4 Hotspots and stops

**Hotspots.** `StopClusterOut` gains `display_latitude`, `display_longitude` and `route_offset_m`.
- **On the route:** the marker is drawn on the display route when the centroid is within 50 m. That covers 31 of 33 (Malanday → Recto) and 20 of 21 / 31 of 31 (Recto → Malanday), moved a median of 3–6 m.
- **Otherwise:** the hotspot is drawn at its centroid and flagged: "Near Jollibee (Malinta)" at 78 m, "Near T Bugallon / Cavite" at 77 m, and one generic hotspot at 151 m.
- **Mixed-direction runs** get no display position.
- **Popups** always show the analytical centroid.

**Verified stops.** `/analytics/canonical-stops?direction=` adds a display position within 100 m.

**Unchanged:** names, label sources and identity.

### 14.5 Remaining anomalies

- **Cut corner:** one Malanday → Recto corner (about 12.97–13.03 km) has no route road within 20 m of the analytical polyline. The display there keeps the polyline's 40 m chord.
- **Hotspots off the route:** the hotspots above lie 77–151 m from the route. That reflects their recorded positions, so they are drawn as recorded and flagged.
- **Heat range on the fixture:** about 11–19 passengers, because the occupancy is synthetic. Real counts will show real contrast on the same scale.

## 15. One trusted route line for every map; jogs removed (2026-11-30)

### 15.1 Why the Trip Map and Demand Hotspots lines differed

There were two route geometries on screen:
- **Demand Hotspots** drew the frontend copy of the analytical corridor (`rutas-frontend/src/data/corridor.js`) as its route line.
- **Trip Map** drew paths cut from the backend display route (`app/data/route_display_geometry.json`).

Hotspot markers were already placed on the display route, so the markers and the line beneath them came from different sources.

The display route itself also had out-and-back jogs, found in browser QA at street zoom:
- near LRT R. Papa;
- at the F. Yuseco / A. H. Lacson junction (a V-notch onto Lacson).

The cause: where `route_roads.json` leaves a gap between two named stretches (Malanday → Recto 10,343–10,763 m and 12,921–13,055 m), the builder let each 5 m sample snap to *any* drivable way. Samples it could not snap stayed on the analytical line, up to 12 m away, so the line stepped between a side street, the carriageway and the analytical line.

A jog detector (a turn over 45° followed within 30 m by a turn back) found 8 jogs on Malanday → Recto and 6 on Recto → Malanday.

### 15.2 Fix

**Geometry source, fixed once** (`scripts/build_route_display_geometry.py`, same OSM snapshot 2026-11-29T10:10:52Z):
- **In a gap between stretches:** only the roads of the stretches on either side are candidates.
- **Continuity:** the way used for the previous sample is kept unless another is more than 5 m closer, so the line never flips between parallel ways.
- **A sample with no candidate:** it takes the interpolated offset of its snapped neighbours, rather than stepping back onto the analytical line.
- **Jogs** are now reported by the builder and pinned at 0 by a test.

**Single source of truth:**
- `GET /analytics/route-geometry` serves exactly the vertices that trip paths are cut from and markers are placed on.
- The Trip Map ("Route line" layer) and Demand Hotspots ("Corridor" layer) both draw it, through `components/map/useRouteLine.js`.
- Demand Hotspots no longer imports the frontend corridor.

**Trip Map:**
- It never draws raw GPS as a line. If the route-constrained path is unavailable, it says so and draws no trip line.
- GPS detail still shows the recorded readings as dots.

**Not changed:** the public Live Route and Stop Zone maps still draw the frontend corridor copy. They are unauthenticated and cannot call the analytics endpoint.

### 15.3 The F. Yuseco → Felix Huertas corner

Section 14.5 called this corner a 40 m cut. It is not one.
- **The traces:** all 54 Malanday → Recto readings there follow the street, east on F. Yuseco then south on Felix Huertas; none takes the A. H. Lacson diagonal.
- **OSM:** maps the last ~50 m of F. Yuseco as pedestrian or unmapped, which made the line look 25–40 m "off road" against named drivable ways only.
- **The display line** follows the traces: it runs straight along F. Yuseco and turns square onto Felix Huertas.

### 15.4 QA (real-coordinate fixture; all 11 trips, every reading)

| | Before | After |
|---|---|---|
| Jogs (turn > 45°), Malanday → Recto / Recto → Malanday | 8 / 6 | 0 / 0 |
| Jogs (turn > 30°) | 19 / 7 | 1 / 0 (a gentle bend) |
| Display route to the recorded traces of its own direction: median / P95 / max | 2.9 / 8.1 / 13.5 m · 2.4 / 7.9 / 14.7 m | 2.9 / 8.2 / 14.6 m · 2.4 / 8.1 / 14.7 m |
| Display route within 10 m of a recorded reading | 98.4% / 99.0% | 98.1% / 98.8% |
| Display route on the OSM centre-line: median / P95 | 0.2 / 0.7 m | 0.2 / 0.8 m |

**Per trip:**
- **Distance from the trusted route:** every rendered vertex is within 0.07 m of the route line the maps draw (100% within 10 / 25 / 50 m).
- **No straight shortcuts:** every step along a piece equals the route distance it covers, so 0 steps cut a chord across a bend or intersection.
- **Rejected readings:** 0.9–3.7% of readings were rejected from display matching (spikes, or more than 50 m off the route).
- **Pieces:** 1–7 per trip (Malanday → Recto) and 2–11 (Recto → Malanday).

**Browser QA** (local stack, fixture) compared the Trip Map and Demand Hotspots side by side at the same places, with no console errors:
- LRT R. Papa;
- F. Yuseco / Felix Huertas;
- Monumento;
- Recto, in both directions.
