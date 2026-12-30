# AquaMQTT

Industrial water and energy monitoring over MQTT and Modbus TCP, built with **simulated** devices.

![Dashboard with three wells, an energy meter and pump control](docs/dashboard.png)

**[Try the online demo](https://shafinrme.github.io/aqua-mqtt/)**. It runs in your browser with invented data, and you can cause problems and watch the alarms. The real system below runs on your own computer.

- **ESP32 firmware** in C++ with an offline queue, watchdog and pump safety, run in the Wokwi simulator
- **MQTT over TLS** with a login and its own topics for every device
- **Modbus TCP gateway** for an energy meter
- **No lost readings:** tests crash the backend, database and broker while data is flowing
- **Alarms, charts and pump control** in a dashboard made for operators

All devices are simulated. Nothing here has run on physical hardware yet. The project was built with AI coding tools.

![How the parts are connected](docs/architecture.svg)

## Run it

Needs Docker Desktop, Node.js 22+ and pnpm.

```bash
pnpm install
pnpm run setup      # creates random passwords, certificates and access rules
pnpm run up         # starts Mosquitto and PostgreSQL
pnpm run migrate    # creates the database tables
pnpm run user:add   # creates your dashboard login; asks for a password
pnpm test           # type check, unit, firmware, security and end-to-end tests
```

Start everything in one terminal, and stop it with Ctrl+C:

```bash
pnpm start                       # add --fault acid, ph-sensor, phase-loss or overload to cause a problem
```

Open <http://localhost:18080> and sign in. To start and stop the parts one by one, use separate terminals instead:

```bash
pnpm run backend    # terminal 1: saves readings, checks alarms, serves the dashboard
pnpm run simulate   # terminal 2: starts two simulated devices
pnpm run meter      # terminal 3: starts a simulated energy meter (Modbus TCP)
pnpm run gateway    # terminal 4: reads the meter and sends its values over MQTT
pnpm run watch      # terminal 5 (optional): shows messages live
```

See the saved readings directly in the database:

```bash
docker compose exec postgres psql -U postgres -d aquamqtt -c "SELECT device_id, seq, measured_at, ph, tds_ppm, temp_c FROM readings ORDER BY received_at DESC LIMIT 10"
```

Simulator options: `--interval 1000` (milliseconds), `--fault acid` or `--fault ph-sensor` (affects the last device), `--site` and `--devices`. If two simulators use the same devices, one of them stops, usually the older one.

`pnpm run logs` shows live logs. `pnpm run down` stops everything and keeps the data.

## ESP32 firmware

`firmware/esp32` is C++ for an ESP32 with an analog pH probe, an analog TDS probe and a DS18B20 temperature sensor. It is made to run in the [Wokwi](https://wokwi.com) simulator; it has not been run on a physical board.

```bash
pnpm run fw:build     # compiles in Docker; the first run downloads the compiler
pnpm test:firmware    # tests the sensor maths and messages on this computer (needs g++)
```

To run it, install the **Wokwi Simulator** extension in VS Code, open the `firmware/esp32` folder itself in VS Code (Wokwi looks for `wokwi.toml` there), then open `diagram.json` and press play. Turn the pH knob fully to either end to simulate a broken probe.

| Pin | Part |
|---|---|
| 34 | pH probe |
| 35 | TDS probe |
| 4 | DS18B20, with a 4.7 kΩ pull-up resistor |
| 2 | LED, on while connected to the broker |
| 18 | Pump relay (an LED in the simulator) |
| 19 | LED switched from the dashboard |

How it handles problems:

- **Broker or network down:** it keeps measuring and holds up to 720 readings (1 hour) in memory, each with its original time. After reconnecting it sends them in order, one at a time, and removes each only when the broker confirms it. If the hour fills up, the oldest are dropped. A restart loses waiting readings.
- **Clock:** it is corrected over the internet every 10 minutes. In a slow simulator it can still fall behind real time.
- **Pump safety:** the pump is off after every start, and stops by itself after 60 seconds without a connection.
- **Program frozen:** a 20-second watchdog restarts the chip, and the next `online` status says `"bootReason": "watchdog"`. In the simulator, type `h` in the serial terminal to try it.
- **Many devices reconnecting:** each waits a slightly different time, so they do not all hit the broker at once.

The compiled firmware contains the device password, so `build/` is ignored by Git.

## Energy meter and Modbus gateway

Many factory devices speak Modbus, not MQTT. `apps/gateway` connects the two:

```
energy meter  --Modbus TCP-->  gateway  --MQTT over TLS-->  broker  -->  backend  -->  dashboard
```

The meter in `apps/meter` is **simulated**: a three-phase supply for a 3.7 kW pump that runs for 4 minutes and rests for 2. Try `pnpm run meter --fault phase-loss` (one dead phase) or `--fault overload`.

Every 5 seconds the gateway reads all values with one request, so they belong to the same moment. The registers are input registers (function 04), each value a 32-bit float in two registers, high word first:

| Address | Value | Address | Value |
|---|---|---|---|
| 0, 2, 4 | Voltage of phase 1, 2, 3 (V) | 14 | Power factor |
| 6, 8, 10 | Current of phase 1, 2, 3 (A) | 16 | Energy counter (kWh) |
| 12 | Total power (W) | | |

This list is our own. A real meter has other addresses, sometimes another number format, and often an RS-485 cable that needs a Modbus TCP converter. Its addresses go in `packages/contracts/src/meter.ts`. The gateway has not been tried with a real meter.

- **Phase voltage** is the lowest of the three phases and **current** is the highest, because an average can hide one dead phase.
- **Impossible values** (such as a power factor of 7) become `null`, so they are treated as a failed sensor.
- **Meter not answering:** after 3 missed answers the gateway reports the meter offline, which becomes an alarm after 30 seconds. It opens a new connection for each try.
- **Energy used** adds up the increases of the counter, so replacing the meter does not give a wrong total.
- **Broker down:** readings wait in memory, like in the simulated wells.
- **Security:** Modbus has no password and no encryption. The gateway only reads, and the simulated meter refuses every write and accepts connections from this computer only. In a real plant, keep Modbus on its own network next to the gateway; only the encrypted MQTT connection should leave it.

The meter's server is written from the Modbus specification, while the gateway uses the `modbus-serial` library, so each one checks the other.

## Dashboard

| A dead electrical phase | On a phone |
|---|---|
| <img src="docs/alarm.png" alt="The energy meter with a phase voltage alarm" width="560"> | <img src="docs/phone.png" alt="The same alarm on a phone" width="250"> |

`apps/dashboard` is a React page served by the backend. It follows the idea behind control-room displays (ISA-101): grey while all is normal, red only for a problem.

- Each value has a small scale with its normal range, so a problem is visible without reading the number.
- Charts cover 15 minutes to 24 hours. The line is the average, the shaded area shows the lowest and highest values, and missing data leaves a gap. If a device's readings arrive late, for example because its clock is slow, the chart follows the device's time and says so.
- Every chart can be read with the arrow keys or shown as a table.
- Operators can start and stop the pump, switch the LED and acknowledge alarms. Viewers can only look.
- Each device shows its health: last start and its reason, firmware, missing readings and connection losses.
- Alarms always have a symbol and words, not only a colour.

**Online demo:** `pnpm run demo:build` makes a version without any server. The same dashboard, simulators and alarm rules run inside the browser, so there is no login, password or real data in it. `.github/workflows/demo.yml` publishes it to GitHub Pages.

## Backend

`apps/backend` moves readings from the broker to PostgreSQL, checks alarms and serves an API.

- **Nothing is confirmed before it is saved.** The broker gets its confirmation only after the database has the reading.
- **Database down:** the backend disconnects from the broker, which holds up to 20,000 messages. The backend retries after 1 second, then waits longer each time, up to 30 seconds.
- **Backend down:** the broker holds messages in the same way, for up to 7 days.
- **Duplicates:** the table's key is site, device, `bootId` and `seq`, so a reading that arrives twice is saved once.
- **Bad messages** are logged, counted and skipped, so one faulty device cannot block the others. A reading whose time is more than 5 minutes in the future is refused.
- **Two times are kept:** `measured_at` from the device and `received_at` from the database. They differ for readings that waited during an outage.
- Only the site in `SITE` is saved.

### Alarms

| Alarm | Starts | Ends |
|---|---|---|
| Low or high | 3 readings in a row are outside the limit | The value is back inside the limit by a small margin |
| Sensor fault | 3 readings in a row are `null` | The sensor gives a value again |
| Offline | The connection is lost for 30 seconds (not a planned shutdown) | The device connects again |

The three readings and the margin stop a value near the limit from starting and ending alarms all the time. A problem that continues stays one alarm, and the worst value is recorded. The limits are in the `alarm_limits` table: pH 6.5 to 8.5, TDS up to 1000 ppm, temperature up to 35 °C, phase voltage 207 to 253 V (230 V ± 10 %) and power up to 5 kW. These are starting values, not a certified standard for any site.

An operator can acknowledge an alarm, which records who has seen it. The alarm still ends only when the problem ends.

### Commands

1. An operator presses a button. The backend checks the role and that the device is online, and saves the command with the user's name.
2. The command goes to the device over MQTT, once.
3. The device switches the output, reports its new state and answers with the command's ID.

Commands use QoS 0 on purpose, and the broker never stores them. A pump that starts hours later because of an old message would be dangerous. If there is no answer within 20 seconds, the dashboard says so and the operator decides. The dashboard always shows the state the device reports, not the state that was requested.

### API

At `http://localhost:18080` (`API_PORT`):

| Address | Returns |
|---|---|
| `/api/health` | Whether the database and broker are reachable |
| `/api/devices` | Each device with its state, latest reading and number of active alarms |
| `/api/devices/<id>/readings` | Readings; options `from`, `to` (ISO times) and `limit` (up to 2000) |
| `/api/devices/<id>/health` | Readings received and missing, starts and connection losses in 24 hours; for a meter also the energy used |
| `/api/devices/<id>/commands` | The last 5 commands. `POST` with `{"target":"pump","on":true}` sends one (operators only) |
| `/api/alarms` | Active alarms; `?state=all` includes ended ones |
| `/api/alarms/<id>/acknowledge` | `POST` only: marks an alarm as seen (operators only) |
| `/api/limits` | The alarm limits |
| `/api/devices/<id>/history` | Readings grouped for charts; `minutes` is 15, 60, 360 or 1440 |
| `/api/live` | Live readings, status changes and alarms (Server-Sent Events) |

Everything except `/api/health` and `/api/login` needs a login. The API accepts connections from this computer only.

### Login

- Passwords are stored as scrypt hashes. `pnpm run user:add` creates a user or changes a password, which also signs that user out everywhere.
- The session cookie cannot be read by scripts or used by other websites. It lasts 12 hours, and the database holds only a hash of it.
- After 5 wrong passwords for one name, or 30 attempts from one address, login is blocked for 15 minutes. The count is in memory, so a restart clears it.
- Changes are accepted only from the dashboard's own address, and a content security policy blocks foreign scripts.
- Live updates stop within 15 seconds after a login ends.

### Changing the tables

To change the tables, add a new numbered file to `apps/backend/migrations` and run `pnpm run migrate`. Files that were already applied must not be edited.

## Topics

`aquamqtt/v1/<site>/<device>/<channel>`

| Channel | Sent by | Received by | Purpose |
|---|---|---|---|
| `telemetry` | Device | Backend | Sensor readings |
| `status` | Device | Backend | Online or offline |
| `command` | Backend | Device | Instructions, such as LED on |
| `ack` | Device | Backend | Confirms a command was handled |

## Messages

Example reading:

```json
{
  "v": 1,
  "deviceId": "sim-well-01",
  "bootId": "0123456789abcdef",
  "seq": 42,
  "ts": "2026-12-28T04:00:00.000Z",
  "metrics": { "ph": 7.12, "tdsPpm": 320, "tempC": 25.1 }
}
```

An energy meter sends these `metrics` instead: `{ "voltageV": 229.1, "currentA": 6.2, "powerKw": 3.7, "powerFactor": 0.86, "energyKwh": 1250.5 }`.

- The format is defined once, in `packages/contracts`, and anything that does not match is rejected. Unknown extra fields are ignored, so new firmware can add a field before the backend is updated.
- `null` means a failed sensor. It is never sent as 0.
- `bootId` and `seq` identify a reading, so duplicates and gaps can be found.
- Readings use QoS 1. While the broker is unreachable, a device keeps up to 1000 readings in memory and sends them later. They are lost if the device restarts first.
- Status is retained, and a Last Will message marks a crashed device offline.

## Tests

| Command | What it checks |
|---|---|
| `pnpm test:unit` | Message rules, alarm rules, rate limits, water and energy models, Modbus requests |
| `pnpm test:firmware` | The ESP32's calculations, messages, offline queue and pump safety, on this computer |
| `pnpm test:infra` | Attacks on the broker and database: fake devices, wrong certificates, forbidden changes |
| `pnpm test:e2e` | The whole path from device or Modbus meter to API, login, commands and alarms |
| `pnpm run test:failure` | Crashes and outages, in a separate Docker project (about 2 minutes) |

`pnpm test` runs all except the failure tests. `.github/workflows/checks.yml` runs everything on each push, builds the firmware and scans for secrets.

The failure tests send readings all the time while they break something, then compare what was sent with what was saved:

| Failure | Result |
|---|---|
| Backend crashes | Nothing lost, nothing saved twice |
| Database crashes | Nothing lost, nothing saved twice |
| Database freezes for 18 seconds | Nothing lost, nothing saved twice |
| Broker restarts | Nothing lost, nothing saved twice |
| Broker crashes | Nothing saved twice; at most the 20 messages it was passing on can be lost |

One case is not covered: if the broker crashes while the backend is also down, up to 60 seconds of waiting messages can be lost, because the broker writes its queue to disk once a minute.

## Security

**Connections**

- All MQTT traffic is encrypted with TLS 1.2 or newer. There is no unencrypted port.
- `pnpm run setup` creates a private certificate authority. Clients, including the ESP32, trust only that one, so nobody else can pretend to be the broker. The broker certificate lasts 397 days; running setup again renews it in its last 30 days.
- All services accept connections from this computer only.

**Permissions**

- Every device and service has its own login; anonymous access is off. The broker stores only password hashes.
- A device can use only its own topics, at its own site. The list is in `infra/devices.json`.
- The backend cannot fake a reading. Its database role can change rows but not tables, and cannot change or delete saved readings or delete commands and alarms.

**Limits**

| What | Limit |
|---|---|
| Messages from one device | 20,000 at once (stored readings after an outage), then 20 per second |
| MQTT message size | 4 KB |
| Wrong passwords | 5 for each name, 30 for each address, in 15 minutes |
| API requests | 1,200 per minute for each address |
| Commands | 30 per minute for each user |

**Secrets**

- Passwords and keys are random, private and ignored by Git.
- `pnpm run scan:secrets` checks everything Git would share, with [gitleaks](https://github.com/gitleaks/gitleaks) and against the real passwords in `.env`.

**Known limits**

- A device that has a valid login could connect with another device's client ID and disconnect it. It still could not read or send that device's data.
- The ESP32 stores its password without flash encryption, so someone holding the board could read it. Real products should use flash encryption and secure boot.
- The extra `test-device` login exists for the automated tests. `pnpm run setup --production` leaves it out.
- The dashboard itself uses plain HTTP, which is safe only because it is limited to this computer. Online, it needs HTTPS.

### Add a device

1. Add it to `infra/devices.json`.
2. Run `pnpm run setup`, then `docker compose restart mosquitto`.
3. Its password is in `.env`.
