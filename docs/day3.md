# Day 3 • Who gets the pizza?

Imagine two riders, Asha at 100 metres and Ravi at 500 metres. Both have room. The kitchen marks your pizza READY. Asha gets the first offer. She ignores it, so after 30 seconds the worker can offer the pizza to Ravi. If both tap Accept now, Asha’s old ticket fails. Ravi can retry safely if the reply gets lost.

## Follow the request in Antigravity

Open the file next to this guide. Numbers point to lines in the Day 3 files in this repository. Empty lines separate steps. Closing braces, parentheses and SQL END lines finish the block they follow.

- **server.ts 3–4** import the background worker and the description of a database query. **12** makes one shared way to send commands to Neon. **13** builds the worker. **14** gives the API its wake-up function. **15–18** run the setup files in order, including 003.sql.
- **server.ts 20–24** schedule a first check for orders left over after a restart. When the app closes, stop the timer before closing the database connections.
- **src/app.ts 7, 11, 49–50** bring in rider routes, receive the optional wake-up function, register those routes and pass the function to the order routes.
- **src/orders.ts 49, 104–107** receive that function. After a successful status update, READY schedules a timer and the restaurant gets its result. Saving READY itself puts the order on the queue. Even if the app shuts down before the timer runs, Neon remembers the job.

## src/riders.ts • M1, M3 and M4

- **1–3** import the server and request types, the database function type and Day 2’s error helper.
- **5** expect an ID in the URL. **6** describe latitude, longitude and an optional message number. **7** tell Swagger to use a login token.
- **8** describe a UUID, the format of our IDs. **9** require the rider ID. **10** require both rider and offer IDs for acceptance.
- **11–13** accept a location object with the listed fields only. **14–15** check the two coordinate ranges. **16** allow a nonnegative whole message number that JavaScript can represent exactly.
- **20–22** verify the signed login pass. The caller must be a rider and the ID on the pass must match the URL. Asha cannot read Ravi’s offers.
- **25–28** register the GPS endpoint and run the checks before the handler. **29** unpack the three possible values. **30** send a database command.
- **31–32** save the first position with server time. PostGIS expects longitude first. 4326 identifies the GPS coordinate system.
- **33–35** when the rider already exists, replace the point and time. Keep the last message number when the new ping omits it.
- **36–38** require a later server time. When both messages carry sequence numbers, only a higher number wins. Without numbers the server can only use arrival time.
- **39–41** return a row only for a saved update. Supply the values separately from the SQL. Send updated=false for a discarded ping.
- **44–47** register GET offers, verify the rider and start the lookup. **48** match each offer to its order and return the two required IDs. **49** look up the rider’s latest GPS report.
- **50** show only that rider’s open, unexpired offers. **51** exclude cancelled or assigned orders. **52** exclude silent riders. **53–55** sort oldest first, bind the caller’s ID and return the list.
- **58–61** register acceptance, check both URL IDs, verify the rider and read the IDs. **62** ask Neon to decide in one transaction. **63–65** return a conflict for an unavailable ticket or the confirmed order and rider IDs.

## src/dispatch.ts • M4 background worker

- **1** reuse the database function type. **3–4** expose one round of work so tests and the running service use the same code.
- **5–8** ask Neon to process a batch and tell us whether any pizza still needs a rider. Return the first result row.
- **11–15** keep a timer, a busy flag, a reminder that more work arrived and a shutdown flag.
- **17–19** replace any previous timer with a new one unless shutdown has started. A timer lets the HTTP request finish independently.
- **22–25** start a round, mark the worker busy, clear the previous reminder and default to a one-second retry after an error.
- **26–30** run the batch. Sixteen jobs means there may be more immediately. With waiting orders check again after 400 ms. An empty queue gets a 30-second safety check. A new READY request wakes it sooner.
- **31–35** log a failed round, mark the worker free and schedule another check. If a new pizza arrived during the round, run again immediately.
- **39–42** expose wake. A busy worker remembers the request. An idle one starts on the next timer turn.
- **44–46** stop future rounds and remove the timer. The database still remembers all waiting orders.

## migrations/003.sql • M3 and M4 in Neon

- **1–6** create a rider location table. The rider ID is unique (2), the point is required (3), the server records its time (4) and the device can supply an optional sequence (5).
- **7** give PostGIS a spatial index so it can narrow the search to nearby points.
- **9–10** put a retry time on each order. Negative infinity means immediately eligible, including older READY rows.
- **11–12** index just the waiting orders by due time and kitchen finish time. **13–14** index active orders by rider to count occupied slots.
- **16–19** create the offer history. Each attempt has its own ticket linked to one order and one rider.
- **20–24** record the start, deadline, closing time and successful acceptance time. Empty acceptance time means no success.
- **25** permit only one open ticket per order. **26** permit only one successful ticket per order. **27–28** speed up inbox and previous-attempt lookups.
- **30–32** define a saved query called occupied_slots. Count each assigned READY or PICKED_UP order once. UNION ALL keeps two different pizzas for the same rider as two slots.
- **33–35** also count pending reservations while the offer is live and the order is still waiting. Cancellation, delivery and expiry release capacity through these conditions.
- **37–40** count the rows for one person. VOLATILE lets the database use fresh information when the function runs again.
- **42–48** start one dispatch transaction. Keep space for an order, a candidate, a deadline and a count starting at zero.
- **49–51** visit due READY orders with no rider. Look up the restaurant’s pickup point.
- **52** take up to 16 in due-time order. Lock each order. SKIP LOCKED lets another worker move on to different pizzas instead of waiting for these.
- **53–55** count the job and close the previous expired ticket when trying again.
- **57–58** find rider IDs and capacities from the latest GPS points. **59–61** count occupied slots in one group per rider. Keep riders with zero work in the search.
- **62** exclude a rider at 60 seconds of silence. **63** require a point within 3000 metres. **64** check for room. A missing count means zero.
- **65–66** prefer riders who have never seen this order, then the least recently tried. Among equally fresh candidates choose shortest distance, then ID for exact ties.
- **67** lock one candidate. Another worker can skip a rider currently being booked. **69–70** check room again after obtaining the lock because another request may have finished in the meantime.
- **71–72** create a ticket lasting 30 seconds. **73–75** if nobody qualifies, set a retry one second ahead. **76** persist the deadline on the order. **77–80** finish the loop and return how many jobs were checked.
- **82–88** start acceptance with a rider and ticket ID. Keep the order, offer, capacity and decision time together.
- **89–92** find the matching rider’s ticket and lock its order first. A missing or foreign ticket cannot win.
- **93–94** read the offer again after waiting. Return the same ID for an already successful ticket. This handles a lost reply.
- **95–97** reject a closed ticket, an assigned order or an order that is no longer READY.
- **99–100** lock the rider second, then read the actual database clock. A delayed worker cannot extend a ticket.
- **101–103** reject expired tickets, excess occupancy or stale GPS. The pending ticket already occupies one slot, so a count equal to capacity is valid.
- **104–107** close an unusable ticket, make the pizza due again and signal failure.
- **108–112** mark the ticket accepted, write the rider on the order and return the ID. PostgreSQL saves both changes together. If either write fails, both roll back.

## test/cloud.ts and test/day2.test.ts • Shared Neon setup

- **cloud.ts 1–5** load assertions, random names, file reading, the test context and PostgreSQL connections. **7–11** check the Neon setting, generate a unique namespace, open up to four connections and create that test area.
- **12–18** remove just that test area after the test, even after a failure. Always close the pool.
- **19–27** borrow a connection, point it at the private tables first and public PostGIS functions second, run the command and release the connection.
- **28–32** ensure PostGIS exists, load migrations 001 through 003 and return the query helper.
- **day2.test.ts 3 and 8** import and call the same setup instead of keeping two copies. The earlier [Day 2 guide](https://github.com/parvvvv/tomato/blob/a63a202/docs/day2.md) uses [the original test numbering](https://github.com/parvvvv/tomato/blob/a63a202/test/day2.test.ts).

## test/day3.test.ts • G1 race tests

- **1–6** bring in comparisons, random signing keys, the test runner, Fastify setup, worker functions and the isolated database. **8–9** describe an actor and a ticket.
- **11–14** start the first test, build the app with evaluation enabled and arrange cleanup. **15–20** ask for three riders, one buyer and one kitchen. Give the riders short names for the example.
- **21–25** build token headers, rider URLs and a GPS request. **26–30** read a rider’s offers and check for HTTP 200. **31–33** submit an acceptance.
- **34–40** create a chosen number of already paid READY orders in the test area. **41–43** start two database workers at once.
- **45–46** reject impossible latitude and another rider’s inbox. **47–50** report a distant location, queue a pizza and confirm no distant offer.
- **51–55** make the job due, send a nearby point, reject an older sample, add a second rider and run workers again.
- **56–58** check the nearest rider wins and another rider cannot claim the ticket. **59–63** move the deadline to now, reject late acceptance, try again and verify the replacement is for the same pizza.
- **64–67** race a late acceptance against two requests for the replacement. Expect one conflict and two identical successes. Verify the saved rider.
- **69–75** create another order and simulate time passing with no response. Adjust the ticket and queue clock together, then run the next round.
- **76–79** check the replacement, reject the old ticket and retire that test order.
- **81–85** mark the farther rider silent for 60 seconds. Queue 35 orders, run two rounds of workers and verify the stale inbox is empty.
- **86–91** require exactly two pending tickets, accept both concurrently and count two occupied slots. **92–95** cancel one through the restaurant route.
- **96–99** retry waiting jobs and check for exactly one replacement. **100–102** cancel that pending job and confirm its ticket is unusable and hidden.
- **105–114** create 100 riders with room for two each. Give them all a recent GPS report at the kitchen.
- **115–125** create a kitchen, a buyer and 300 test orders at the same point.
- **126–128** run two workers side by side ten times. **129–133** compare the reservation count with distinct order IDs and the largest final rider load. Expect 200, 200 and 2. The 100 remaining jobs must wait.
- **136–145** set a test deadline, build a clean app and create a single rider, buyer and kitchen. **146–151** select the rider, insert a READY order and let one batch find no available rider.
- **152–157** send a GPS update and start a fresh worker without repeating READY. Arrange cleanup. **158–163** poll the inbox briefly and fail if the saved job never becomes an offer.

## Explain it back

1. Why does a rider with capacity two and two pending offers have no room for a third?
2. If the timer runs late, which acceptance check protects the 30-second deadline?
3. If the server shuts down immediately after READY, where does the new worker find that order?
4. Why does a rider’s fifth GPS ping update the same row?
