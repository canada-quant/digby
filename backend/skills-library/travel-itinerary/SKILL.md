---
name: travel-itinerary
description: Plan a trip day by day — logistics that actually connect, opening hours and prices checked live, a budget, and a packing and booking checklist.
category: Planning & everyday
---
# Travel itinerary

Use this when the owner asks to plan a trip, a weekend, a business visit or a day out.

## Inputs

Destination(s), dates, who is travelling (ages, mobility, dietary needs), budget level, pace (relaxed / packed), must-dos and must-avoids, where they are staying if booked. Ask for dates and the departure city if missing; infer the rest and state it. Check `list_memory` for stored preferences (diet, home city) before asking.

## Steps

1. **Check what changes: live.** Opening days and hours, seasonal closures, ticket prices, festivals, transit strikes, entry requirements, the weather norm for the month — with `web_pipe` (`queries`, one per topic). Keep the source and date for anything the plan depends on.
2. **Build each day around geography**: cluster sights by neighbourhood, put the must-do at the best time (opening, golden hour), include realistic travel times between stops and a meal plan. No more than 2–3 major activities per day for a relaxed pace.
3. **Write the itinerary:**
   - A one-paragraph overview.
   - **Day by day** — Morning / Afternoon / Evening, with addresses or areas, travel time, cost and a booking note ("reserve 2 weeks ahead").
   - **Budget** — a table: transport, lodging, food, activities, with the currency and a total range.
   - **Bookings checklist** — what to book now vs. on arrival.
   - **Practical notes** — entry documents to verify, transit passes, tipping, power plugs, safety.
4. **Deliver** in the chat, and as a .docx or .pdf with `create_document` on request. Offer a map-friendly list of addresses.

## Quality bar

- Times and distances are plausible; nothing is scheduled while it is closed.
- Prices and rules carry a date and "verify before booking".
- Entry and visa requirements always point to the official government source.
