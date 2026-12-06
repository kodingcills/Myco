# Canvas desktop stream acceptance

The live Canvas serves the built viewer and the desktop API on the same loopback origin. The operator maps Canvas desktop IDs to the published controller ports for the run being observed. The Canvas scenario names and timeline remain example data. Use the desktop ID in the Focus header to verify the mapping. Opening the standalone viewer or a Canvas URL without `live=1` uses the existing offline behavior.

## Test 7 · one real fleet desktop

1. Keep the existing operator run and its VM lock held. Pick its one running `myco-fleet-*` desktop and leave a scratch Calc sheet ready. Use a desktop outside any trial that counts as evidence. The bridge itself needs no VM lock.
2. From the repo root, build the viewer. In the commands below, set `fleet_container` to the run's exact container name. Start the bridge in its own terminal while the operator run stays active.

   ```sh
   pnpm --filter viewer build
   fleet_container=myco-fleet-REPLACE_WITH_RUN_CONTAINER_SUFFIX
   published=$(docker port "$fleet_container" 5000/tcp)
   case "$published" in
     127.0.0.1:[0-9]*) node viewer/scripts/desktop-bridge.mjs --desktop "d1=${published##*:}" ;;
     *) printf '%s\n' 'Expected one loopback controller port' >&2; exit 1 ;;
   esac
   ```

3. Open the URL printed by the bridge. Find a card with desktop 1 and a Live thumbnail. Open that card in Focus, or go directly to `http://127.0.0.1:4317/#/canvas?live=1&scenario=scale&focus=scale-ext-061`. Confirm the selected desktop says Live and the screen matches the scratch sheet.
4. With the desktop view-only, click an empty cell, then press `x` with the pointer over the frame. Verify the cell selection and contents stay as they were and no `dispatched` entry appears.
5. Click **Take over** once the button has been visible for half a second. Click an empty cell in the frame once and press `a` once. Verify the scratch sheet selects that cell and displays the key. Wait for both updates before clicking **Hand back**.
6. Click another cell and press `z`. Verify the desktop selection and contents stay as they were. The bridge's audit must show `granted`, then two `dispatched` entries for `d1` with kinds `click` and `key`, then `revoked` with reason `hand back`. Neither attempted input outside the grant should appear. Stop the bridge with Ctrl-C after the check.

Click, drag, and supported key presses or chords are sent as individual controller actions. Escape closes Focus, which revokes control. The bridge revokes control on a dropped stream, a view change, or after 60 seconds. A recovered stream comes back view-only.

One action the controller has already received can finish just after **Hand back**. Handing back drops queued input and stops the bridge from dispatching further actions. The bridge accepts screenshot bodies up to 8 MiB.
