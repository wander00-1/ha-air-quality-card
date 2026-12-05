# Air Quality Card for Home Assistant

A dashboard card for Home Assistant that turns your air quality sensors into a live dashboard: an AQI gauge, a tile per pollutant with a colour-coded status, 24-hour trend graphs, and temperature and humidity at a glance. It works with any sensor integration and runs entirely on your own entities, with no cloud.

Every part of the card is yours to shape. Pick which pollutants appear and in what order, set your own Good / Moderate / High thresholds for each one, add any sensor as a custom tile, choose a fixed number of columns or let the grid fit the space, and show tiles as live values or as history graphs. Hide the gauge for a tiles-only card, or match it to your local AQI standard. All of it is done in the visual editor, no YAML required.

![Default view on the left, 24-hour history view on the right](screenshots/card-preview.png)

*The same card in its default view (left) and with tiles showing 24-hour history (right).*

### Make it yours

![Tiles-only card with the gauge hidden, and a single-column card of history graphs](screenshots/card-layouts.png)

*Left: gauge hidden, tiles in an automatic grid. Right: one column, tiles showing history.*

## Features

| What you can change | How |
|---|---|
| **Which pollutants show, and their order** | 15 built in: PM1.0, PM2.5, PM4.0, PM10, VOC, CO₂, NO₂, NH₃, CH₄, H₂, C₂H₅OH, RH, SO₂, O₃ and CO. Add tiles from a dropdown, drag or use ▲▼ to reorder, ✕ to remove. The editor only lists the tiles you've added |
| **Thresholds per pollutant** | Defaults are based on WHO, EPA and ASHRAE guidance where it exists. Open a tile's ⚙ settings to set your own Good / Moderate / High limits. Each tile shows a colour-coded status and a progress bar against them |
| **Any other sensor** | Add a custom tile with its own label, unit and thresholds |
| **Tile labels** | Rename any tile, or switch to full chemical names (Carbon Dioxide instead of CO₂) |
| **Layout** | Automatic grid, or a fixed number of columns from 1 to 10 |
| **Default tile view** | Start with live values or with 24-hour graphs. Tap any tile to switch all tiles between the two. Graph lines change colour as they cross your thresholds |
| **The gauge** | Show or hide it. Use your AQI sensor directly, or a 0 to 100 score computed from PM2.5, VOC and CO₂. Either way it's coloured and labelled Good, Moderate, Poor or Bad |
| **AQI scale** | US EPA 0 to 500 by default, or set your own maximum and bands for UK DAQI, Canada AQHI and others |
| **Header** | Show the device name, set your own name, or hide it |
| **Climate** | Add temperature and humidity for live values and a combined 24-hour graph, or leave them out |

### Works with any sensor

There are no hardcoded entities, so it works with any sensor integration. A sensor that goes offline shows as Unavailable rather than a stale reading. The graphs need [mini-graph-card](https://github.com/kalkih/mini-graph-card) (see [Dependencies](#dependencies)).

## Installation

### Marketplace (recommended)

[![Open your Home Assistant instance and open this repository in the Marketplace.](https://my.home-assistant.io/badges/marketplace_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=wander00-1&repository=ha-air-quality-card)

On Home Assistant 2026.11 or newer:

1. Go to **Settings → Marketplace** and search for **Air Quality Card**
2. Install it and reload your browser

On 2026.10 or older, search for **Air Quality Card** in HACS instead. The badge above opens the card in either.

### Manual

Copy `air-quality-card.js` to `/config/www/` and add a Lovelace resource:

```yaml
url: /local/air-quality-card.js
type: module
```

## Dependencies

Install [mini-graph-card](https://github.com/kalkih/mini-graph-card) from the Marketplace (or HACS on 2026.10 or older). It powers two features:
- The temperature and humidity trend graph (climate section)
- The 24-hour history graphs shown when tiles are flipped

The card renders without it — the climate graph slot and tile history backs will be empty.

## Configuration

Use the visual editor, or add YAML manually:

```yaml
type: custom:air-quality-card
aqi_entity: sensor.air_quality_index        # optional — uses value directly
pm25_entity: sensor.particulate_matter_2_5um
pm1_entity: sensor.particulate_matter_1um
pm4_entity: sensor.particulate_matter_4um
pm10_entity: sensor.particulate_matter_10um
voc_entity: sensor.volatile_organic_compounds_index
co2_entity: sensor.carbon_dioxide
no2_entity: sensor.nitrogen_dioxide
temperature_entity: sensor.temperature
humidity_entity: sensor.humidity
show_name: true
show_gauge: true             # false hides the AQI gauge
tile_default: current        # current | history
tile_order: [pm1, pm25, pm4, pm10, voc, co2]
# Optional: custom AQI gauge scale (defaults to US EPA 0–500)
# aqi_use_defaults: false
# aqi_max: 10
# aqi_t1: 3
# aqi_t2: 6
# aqi_t3: 9
```

#### Custom tiles

Custom tiles can be added via the visual editor or YAML. Each instance gets a numbered key:

```yaml
tile_order: [pm25, co2, custom_1, custom_2]
custom_1_entity: sensor.my_sensor
custom_1_name: My Sensor
custom_1_unit: ppb
custom_1_t1: 100    # Good ≤
custom_1_t2: 200    # Moderate ≤
custom_1_t3: 300    # High ≤
custom_2_entity: sensor.another_sensor
custom_2_name: Another Sensor
custom_2_unit: ppm
custom_2_t1: 5
custom_2_t2: 10
custom_2_t3: 20
```

### Entity keys

| Key | Required for gauge | Description |
|-----|:--------:|-------------|
| `aqi_entity` | — | Native AQI sensor — value used directly; falls back to computed score |
| `pm25_entity` | ✅* | PM2.5 sensor (µg/m³) — used for scoring |
| `pm1_entity` | — | PM1.0 sensor (µg/m³) |
| `pm4_entity` | — | PM4.0 sensor (µg/m³) |
| `pm10_entity` | — | PM10 sensor (µg/m³) |
| `voc_entity` | Recommended† | VOC index sensor — used for scoring |
| `co2_entity` | Recommended† | CO₂ sensor (ppm) — used for scoring |
| `no2_entity` | — | NO₂ sensor (µg/m³) |
| `nh3_entity` | — | NH₃ ammonia sensor (µg/m³) |
| `ch4_entity` | — | CH₄ methane sensor (ppm) |
| `h2_entity` | — | H₂ hydrogen sensor (ppm) |
| `ethanol_entity` | — | C₂H₅OH ethanol sensor (ppm) |
| `rh_entity` | — | Relative humidity tile (%) |
| `so2_entity` | — | SO₂ sensor (ppb) |
| `o3_entity` | — | O₃ ozone sensor (ppb) |
| `co_entity` | — | CO sensor (ppm) |
| `temperature_entity` | — | Temperature sensor (value display + trend graph) |
| `humidity_entity` | — | Humidity sensor (value display + trend graph) |

\* The gauge needs `pm25_entity` unless `aqi_entity` is provided. Without either, it shows Unavailable. With `show_gauge: false`, no entity is required: add only the tiles you want.

† Without an `aqi_entity`, the gauge score is computed from PM2.5, VOC and CO₂ (see [Computed score](#computed-score)). PM2.5 alone is enough for a score, but VOC and CO₂ each add to it. If you leave one out, or it goes offline, it adds nothing, so the score only reflects the sensors you have and can read lower than the real air quality.

### Display options

| Key | Default | Description |
|-----|:-------:|-------------|
| `show_name` | `true` | Show the device name at the top of the card |
| `show_gauge` | `true` | Show the circular AQI gauge. Set to `false` for a tiles-only layout (temperature and humidity still show if configured) |
| `name` | — | Override the device name with a custom string |
| `tile_default` | `current` | What tiles show when the card loads: `current` for live values, `history` for 24h graphs. Tapping any tile switches all tiles to the other view until the next tap |
| `use_chemical_names` | `false` | Show full chemical names on tiles (e.g. Carbon Dioxide instead of CO₂) |
| `columns` | — | Fixed number of tile columns (1–10); leave blank for automatic layout |
| `aqi_use_defaults` | `true` | Use US EPA AQI scale (0–500). Set to `false` to enable custom scale fields below |
| `aqi_max` | `500` | Gauge maximum — only used when `aqi_use_defaults: false` |
| `aqi_t1` | `50` | Good threshold — scores up to this value are Good |
| `aqi_t2` | `100` | Moderate threshold — scores up to this value are Moderate |
| `aqi_t3` | `200` | Poor threshold — scores up to this value are Poor; above is Bad |

## Scoring

### Native AQI entity

If `aqi_entity` is configured, the sensor value is used directly, rounded to a whole number (anything below 0 shows as 0). The gauge arc fills proportionally across the configured scale (default 0–500, matching the US EPA standard). Values are capped at the gauge maximum — if your sensor can report above the maximum you set, the displayed number will be capped at that maximum rather than showing the real value, so set it higher than your expected peak.

By default the card uses US EPA bands:

| Score | Status |
|:-----:|--------|
| 0–50 | Good |
| 51–100 | Moderate |
| 101–200 | Poor |
| > 200 | Bad |

#### Configurable AQI scale

If your sensor uses a different standard, you can customise the gauge via the visual editor (uncheck **Use default AQI scale**) or YAML:

```yaml
aqi_use_defaults: false   # disable US EPA defaults
aqi_max: 10               # gauge maximum (e.g. UK DAQI or Canada AQHI)
aqi_t1: 3                 # Good up to this value
aqi_t2: 6                 # Moderate up to this value
aqi_t3: 9                 # Poor up to this value
                          # Bad = anything above aqi_t3
```

Example scales:

| Standard | `aqi_max` | `aqi_t1` | `aqi_t2` | `aqi_t3` |
|----------|:---------:|:--------:|:--------:|:--------:|
| US EPA (default) | 500 | 50 | 100 | 200 |
| UK DAQI | 10 | 3 | 6 | 9 |
| Canada AQHI | 11 | 3 | 6 | 10 |
| China AQI | 500 | 50 | 100 | 200 |
| India AQI | 500 | 50 | 100 | 200 |

### Computed score

If no `aqi_entity` is provided, a score from **0 (clean) to 100 (very polluted)** is computed from available sensors. PM2.5 is needed for a score. A missing or offline VOC or CO₂ sensor adds 0 points, so the score is only as complete as the sensors behind it.

| Pollutant | Max Penalty | Reference |
|-----------|:-----------:|-----------|
| PM2.5 | 40 pts | US EPA 24h standard (35 µg/m³) |
| VOC | 25 pts | Index 300 |
| CO₂ | 35 pts | Baseline 400 ppm, ceiling 2000 ppm |

| Score | Status |
|:-----:|--------|
| 0–25 | Good |
| 26–50 | Moderate |
| 51–75 | Poor |
| 76–100 | Bad |

If no scoring entity is available the gauge displays `—` and shows "Unavailable".

## Tile Thresholds

Default thresholds (all configurable per card in the visual editor):

| Pollutant | Good | Moderate | High | Very High |
|-----------|------|----------|------|-----------|
| PM1.0 | ≤ 10 µg/m³ | ≤ 25 | ≤ 50 | > 50 |
| PM2.5 | ≤ 12 µg/m³ | ≤ 35 | ≤ 55 | > 55 |
| PM4.0 | ≤ 12 µg/m³ | ≤ 35 | ≤ 55 | > 55 |
| PM10 | ≤ 50 µg/m³ | ≤ 100 | ≤ 150 | > 150 |
| VOC | ≤ 150 idx | ≤ 250 | ≤ 400 | > 400 |
| CO₂ | ≤ 800 ppm | ≤ 1000 | ≤ 1500 | > 1500 |
| NO₂ | ≤ 40 µg/m³ | ≤ 100 | ≤ 200 | > 200 |
| NH₃ | ≤ 200 µg/m³ | ≤ 1000 | ≤ 1500 | > 1500 |
| CH₄ | ≤ 1000 ppm | ≤ 5000 | ≤ 25000 | > 25000 |
| H₂ | ≤ 500 ppm | ≤ 2000 | ≤ 10000 | > 10000 |
| C₂H₅OH | ≤ 100 ppm | ≤ 500 | ≤ 1000 | > 1000 |
| RH | ≤ 60 % | ≤ 70 | ≤ 80 | > 80 |
| SO₂ | ≤ 35 ppb | ≤ 75 | ≤ 185 | > 185 |
| O₃ | ≤ 54 ppb | ≤ 70 | ≤ 85 | > 85 |
| CO | ≤ 4.4 ppm | ≤ 9.4 | ≤ 12.4 | > 12.4 |

## Development Roadmap

- [x] **v0.1** — HACS project scaffold (hacs.json, README, card registration)
- [x] **v0.2** — Core card rendering with entity inputs and scoring engine
- [x] **v0.3** — Pollutant tiles with status labels and progress bars
- [x] **v0.4** — Visual config editor using `ha-form` with entity selectors
- [x] **v0.5** — Combined temperature + humidity trend graph via mini-graph-card
- [x] **v0.6** — Unavailable/unknown entity state handling; native AQI entity support; extended sensor support (NO₂, NH₃, CH₄, H₂, C₂H₅OH, RH, PM4.0); per-card configurable thresholds; tap tile to open entity detail (replaced by the history flip in v1.2)
- [x] **v0.7** — Responsive tile layout; tile width cap; optional fixed column count; combined temperature/humidity graph with correct proportions at all card widths
- [x] **v1.0** — Pollutant label overrides; per-tile settings sections; stable release; HACS default repository submission
- [x] **v1.1** — Compact tile editor (add/remove/reorder inline); custom tiles; SO₂, O₃, CO pollutant tiles
- [x] **v1.2** — 24-hour tile history flip; threshold-coloured graph line; `tile_default` setting; unavailable-sensor graceful fallback
- [x] **v1.3** — Configurable AQI gauge scale; temperature and custom tile units read from entity attributes
- [x] **v1.4** — Option to hide the AQI gauge for a tiles-only layout

## Credits

- **Design concept** — [jerahmeel-sudo](https://github.com/jerahmeel-sudo/Custom-Air-Quality-Card-with-score-trends-and-pollutant-tiles/) — original card layout and visual design that inspired this implementation
- **Scoring thresholds** — based on WHO, EPA, and ASHRAE guidelines where they exist

## License

[MIT](LICENSE)
