# Moonshot Project: conversation export and handoff

Note for the reader: this is a turn-by-turn record written from the conversation, not a verbatim transcript. The raw chat text was not available to export. Decisions, requirements and file details are accurate as of the end of the conversation.

## 1. Project in one paragraph

An application for fire service and EMT / first responders. Dispatch receives a call (patient info, address, how critical it is) and assigns it to an available unit. The responder sees the incident on a phone or tablet and updates status. So far this is wireframes only. There is no working code and no backend.

## 2. Where things are

- Design canvas (six static screens): https://claude.ai/artifact/Fje1NNmyvHMbRprBnLfXhB
- Git repo (target, was empty): https://github.com/nferencko/Moonshot_Project.git
- A local commit of the repo contents was made but NOT pushed, because no GitHub credentials were available. It was packaged as `Moonshot_Project.zip` (contains `canvas/`, `docs/conversation-summary.md`, `README.md`, and the commit on branch `main`). To publish: unzip, `cd Moonshot_Project`, `git push -u origin main`.
- The wireframe files are `.dc.html` files that load `./support.js`, provided by the Claude canvas runtime. That file is not in the repo, so the files do not render as designed outside the canvas.

## 3. Conversation log

1. **User:** Wants an app for fire and EMT where dispatch receives a call with patient info, address and criticality, then assigns it to an available unit. Asked what is needed and for a skeleton with no working code.
   **Claude:** Gave a feature list for computer-aided dispatch (CAD), compliance notes, and built a desktop wireframe of the dispatcher console on the design canvas.

2. **User:** Asked to move the conversation into a new chat called "Moonshot."
   **Claude:** Can't create or move chats. Suggested renaming this chat and offered a summary to paste into a new one.

3. **User:** Asked for a summary of the canvas to decide what to add.
   **Claude:** Summarized the screens and listed gaps: duplicate calls, incident timeline, manual unit override, mutual aid, hospital destination, supervisor dashboard, login and roles, alerts, premise history, fire-specific fields, offline behavior, compliance.

4. **User:** For available units, sort by closest to the call. Also wants the responder's view once dispatch enters information.
   **Claude:** Sorted the Available group closest first with distance and ETA, and built two phone screens for the responder.

5. **User:** Fill in the gaps. For duplicate calls, don't create a new incident; just show "incident already reported." Asked whether Claude needs anything else.
   **Claude:** Asked three questions (priority scheme, call mix, hospitals and mutual aid). User answered "what you have" and added: a place for dispatch to enter required materials needed. Claude kept the defaults, added the materials section and fire details, and built the incident detail, supervisor dashboard, and sign-in screens.

6. **User:** Asked how to zoom in on the canvas. **Claude:** Explained pinch or Ctrl/Cmd-scroll, pan, focus view.

7. **User:** Split "Acknowledge & en route" into two buttons. If dispatch can't reach a unit, dispatch should be able to call the unit's personal phone number.
   **Claude:** Made separate Acknowledge and En route buttons, split them in the timeline and status steps, added a Contact unit panel for dispatch, and added a personal phone field at crew sign-in.

8. **User:** Asked to put the conversation and canvas files in the git repo. **Claude:** Cloned the empty repo, committed files plus a README and summary, but the push failed (no credentials). Provided a zip.

9. **User:** Asked what Claude needs to push from here. **Claude:** A fine-grained GitHub token limited to that repo with Contents read and write and a short expiry, to be revoked after; or an SSH deploy key (may be blocked). Pushing from the user's machine with the zip is also fine.

10. **User:** Asked for this export file.

## 4. Requirements and decisions

**Core features suggested:** call intake; address verification; priority and nature codes with dispatcher override; unit status tracking (available, dispatched, en route, on scene, transporting, at hospital, out of service); unit recommendation by closest available unit that fits the call type, with dispatcher confirmation; incident timeline; timestamped notes and audit log; premise and hazard notes; mutual aid; roles and permissions; offline and failover behavior. Later: field app for units, hospital availability, ePCR and records integration, reporting.

**Decisions made by the user:**
- Available units sorted closest to the incident first (distance and ETA shown).
- Duplicate call: do not create a new incident. Show an "Incident already reported" notice linking to the existing incident.
- Keep priority levels P1 to P4 for now (agency codes may differ).
- Call mix includes both EMS and fire.
- Include hospital destination and availability, and mutual aid.
- Dispatch can enter "resources and materials needed" (checkboxes plus free text); shown on responder screens.
- Acknowledge and En route are two separate responder buttons.
- If dispatch can't reach a unit, they can call crew members' personal phones. Crew enter their personal number at sign-in.

## 5. Screen specifications (all static wireframes with [bracketed] placeholders)

**Main.dc.html: Dispatcher console (1440 wide).**
- Top bar: agency name, shift, dispatcher, connection status, open calls, units available, time. A red alert strip below it (P1 unassigned too long, unit not reporting) with a Review alerts button.
- Left: call queue (pending, active, closed) with P1 to P4 badges (symbol plus label), nature, address, wait time.
- Center: call intake form (caller, callback, caller relation; incident address with Verify on map; apt or cross street; nature of call; priority radio P1 to P4; fire details: structure type, floors, hydrant, persons trapped, smoke, flames, gas or electric hazard; resources and materials needed checkboxes: extrication tools, ladder or aerial, hazmat team, bariatric stretcher, water rescue gear, heavy rescue, foam, utility shutoff, police, air medical, plus other; patient name, age, sex; conscious, breathing, bleeding; scene hazards; narrative; Save draft; Create incident and recommend units). An "Incident already reported" banner appears when a match is found. Map placeholder below.
- Right: recommended units with ETA and Assign buttons, a Choose a different unit / reassign button, unit status board grouped by status (Available is sorted closest first), and a Contact unit panel (radio hail, tablet alert, crew personal phones, home station, each attempt logged).

**Responder_Alert.dc.html: phone, when dispatched.** Unit and crew header with DISPATCHED badge; red P1 banner with ETA and distance; nature of call; address with Navigate button; patient summary; materials and resources requested; scene safety box; dispatch notes with caller callback; other units responding; buttons: Acknowledge, En route, Call dispatch.

**Responder_Active.dc.html: phone, during the call.** Status steps (Dispatched, Acknowledged, En route, then buttons for On scene, Transporting, At hospital, Clear and available); route map placeholder; incident summary including materials requested; note box with Request backup and Send note; Call dispatch and Emergency buttons.

**Incident_Detail.dc.html:** timeline (call received, incident created, dispatched, acknowledged, en route, on scene, notes, transporting, at hospital, cleared) with dispatcher note box; incident info; assigned units with Call crew and Reassign; premise and address history; hospital destination list with open or diversion status; mutual aid request form with status; audit log table.

**Supervisor.dc.html:** metric tiles (calls today, average call-to-dispatch, average response time, active incidents, units available); alerts list; response time and call volume chart placeholders; unit utilization; system status and failover; reports and compliance (exports, audit log search, data retention).

**Sign_In.dc.html:** username, password, role (call-taker, dispatcher, supervisor, responder crew); crew unit, crew names, and personal phone for dispatch; draft role permissions table; note that patient information access is logged.

## 6. Open questions and placeholders

- Role permissions table is a draft; confirm against agency policy.
- Alert thresholds and data retention period are blank.
- Map, charts, routing and live unit positions are placeholders (need a mapping and routing service and GPS from each unit).
- Priority and nature-of-call codes should be replaced with the agency's own protocols.
- The intake form is long; consider showing the fire or medical sections only for the matching call type.
- Board sizes on the canvas were estimated and not visually checked, so some may need trimming.
- Personal phone numbers need a policy on who sees them, opt-in, and retention.

## 7. Compliance and risk (carry forward)

- Patient names, ages and medical details are protected health information; HIPAA may apply depending on data flows. Involve the agency's compliance or legal contact early.
- Dispatch is life-critical. Treat as a prototype or training tool until tested against agency protocols, ideally in parallel with a licensed CAD system.
- Integrating with 911 phone systems (ANI/ALI) is a separate, heavily regulated effort.

## 8. Suggested next steps

1. Push the repo (see section 2).
2. Visually check the canvas and fix board sizes.
3. Add a settings screen for alert thresholds.
4. Make the intake form adapt to call type.
5. Sketch a data model, then build a first working slice: intake, assign, responder status.
