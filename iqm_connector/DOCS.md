# IQM Connector

## Instellen
1. Open **IQ Messenger** in de zijbalk → tab **Verbinding**.
2. Vul host, poort, API-versie (v1/v2/v3), gebruikersnaam en wachtwoord in en kies **Opslaan**.
3. **Verbinding testen** haalt bij v2/v3 een token op.
4. **Keuzelijsten laden** haalt de REST_API-codes (device, event, source, category, type, phase, priority) uit IQ Messenger, zodat je ze in de velden kunt kiezen.

## Regels
Een regel kijkt naar één entity. Als die van status verandert naar **Naar status** (en eventueel van **Van status**), stuurt de app een event.

- **Bericht** en **Locatie** mogen HA-templates bevatten. Beschikbaar: `entity_id`, `friendly_name`, `from_state`, `to_state`, plus alles uit HA, bijv. `{{ states('sensor.temperatuur') }}`.
- **Cooldown** voorkomt dat een flapperende sensor tientallen alarmen geeft.
- **Reset**: stuurt een tweede event met hetzelfde event-ID als de status terugvalt (bijv. andere phase).
- Overgangen van/naar `unavailable` of `unknown` worden genegeerd, zodat een herstart geen alarmen geeft.

## Opslag
Verbinding en regels staan in `/data/iqm.json` van deze app, inclusief het wachtwoord.
Gebruik bij voorkeur een apart IQM-account met alleen rechten op de REST API.
