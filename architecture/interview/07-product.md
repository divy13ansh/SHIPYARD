# Interview — Product

For a product/PM or founder-style round about this project. Answers are grounded in what the
system actually does, which is where most candidates get caught.

---

## Positioning

**1. What is this product, in one sentence for a developer?**
Draw your app as a graph and ShipYard deploys each node into accounts you already own, then
wires them together so the frontend gets the API's URL without you copy-pasting it.

**2. Who is the user and what do they do today instead?**
A small-team dev or solo builder running 2–5 services across Vercel, Render and a database
provider. Today: five dashboards, env vars copied by hand, and a broken deploy when a backend
URL changes.

**3. What is the wedge?**
The wiring. Deployment platforms are commodity; "the graph knows that the frontend needs
`API_URL` and keeps it correct across redeploys and domain moves" is the part nobody does well.

**4. What's the closest competitor and why doesn't it win?**
Vercel/Render each do deployment excellently but only in their own account, so they will never
own a cross-provider graph. Railway/Heroku want you on their runtime. A canvas tool without a
deploy engine (Erase/Excalidraw-style) has no teeth.

**5. Why self-hosted?**
The product's promise is "you own the infrastructure". Holding credentials to five clouds as a
SaaS is a much bigger trust ask than running a container on your own box, and it is what lets
users bring their own accounts from day one.

**6. Who is explicitly *not* the target?**
Enterprises with platform teams (they have internal tooling and compliance review), and
non-technical users (they do not own cloud accounts). Pretending otherwise distorts the
roadmap.

**7. What's the "aha" moment?**
First time a deploy succeeds because the URL was already wired — no env var typed. In-product
that is the moment the link edge is drawn and the next build shows the variable.

## User experience and scope

**8. Why a canvas instead of a list of services?**
Because the question users actually have is "what talks to what", and a list cannot answer it.
The graph also gives the agent something concrete to reason about.

**9. What's the risk of the canvas metaphor?**
Cost of a first plan: a blank grid is more intimidating than a form. Mitigation is presets and
"the agent draws it for you", which is precisely why the agent exists.

**10. Why does the agent need approval instead of acting directly?**
Deploys cost money and downtime. An approval card with a diff costs the user two seconds and
buys back the trust that makes the feature usable at all.

**11. When would you remove the approval step?**
Never for deploy/delete. For read-only and single-key env changes you could allow direct
action with an undo — the risk is proportional to reversibility.

**12. What's the most under-designed surface right now?**
Deployment logs. For some providers they are fetched live and not stored, so "why did my build
fail" is worse than it should be. That is the next visible quality win.

**13. Which feature would you cut?**
The 3D topology view, if something had to go. It is a readability nicety; the wiring and the
detection are the product.

**14. What did you ship that users did not ask for but needed?**
`detect_commands`. Nobody asks for "infer my install command", but a wrong guess produces a red
build that looks like the platform's fault.

## Metrics

**15. What's the north-star metric?**
Successful deploys per active project per week, *with at least one link*. That combination
means the graph is real and being exercised, not just drawn.

**16. What are your leading indicators?**
Time from project creation to first successful deploy; percentage of services with a
`deployTarget` set; number of env vars typed by hand (should trend down as links grow).

**17. What's a vanity metric here?**
Total services created. A canvas full of nodes that never deployed means nothing.

**18. How would you measure the agent's value?**
Turn success rate (a plan proposed and applied without error), turns per task (lower is
better), and the share of plans approved on the first attempt.

**19. What would make you kill the agent feature?**
If turns per task stayed at 1 for most work — i.e. it never saves a user multiple steps — it is
an expensive text box.

**20. How do you measure trust?**
Approval rate by op type, and the share of approved plans that fail at apply. A high approval
rate with a high failure rate means users trust it more than it deserves — the worst state.

## Roadmap and trade-offs

**21. What are the next three things you'd build?**
(1) Persist provider logs so failures explain themselves; (2) a real migration runner (the
current "apply the SQL by hand" story is fine for one user, not ten); (3) per-user token
budgets so the agent has a cost ceiling.

**22. How would you approach teams/multi-user?**
An `orgs` table above projects, an actor-aware repository layer, then roles (viewer/deployer/
admin). The tenancy model already enforces ownership in SQL, which is the hard part to add
later.

**23. What's the pricing model, given users pay providers directly?**
Per-seat for the control plane + metered agent usage above a free tier. You cannot take a
margin on someone else's Vercel bill without becoming a reseller.

**24. What feature would most increase retention?**
Automatic environment promotion (preview → production with the same graph). It makes the tool
part of the release ritual rather than a one-time setup.

**25. Where's the ceiling on providers?**
The adapter interface scales linearly, but each new provider is a status-mapping and
credential-support burden forever. Support the three users ask for; resist the rest.

**26. How do you handle the "it worked in preview" class of bug?**
The link refresh at deploy time is the mitigation: values are re-resolved before the build
snapshots them, so a moved backend does not silently ship a stale URL.

## Competitive and strategic

**27. What happens if Vercel ships "a canvas"?**
They will ship a canvas *for Vercel*. The cross-provider graph plus self-hosting is a different
claim, and being the neutral layer is defensible in a way that being a Vercel skin is not.

**28. What's the defensible part?**
The accumulated correctness: ordering rules, link refresh semantics, build-time inlining
awareness, per-provider status mapping. None of it is patentable; all of it is expensive to
rediscover.

**29. What would you open-source and what would you keep?**
Open: the adapters and the agent harness reusability. Keep: nothing, honestly — self-hosted is
the business model, and the moat is maintenance, not secrets.

**30. Who's the user you'd say no to in the next six months?**
Someone asking for Kubernetes manifests with custom RBAC. It is a different product with a
different buyer, and it would pull the canvas toward infra-as-code.

## Risky-product judgement calls

**31. Should the agent be able to run shell commands?**
No. It would turn a bounded tool-call surface into arbitrary execution, and the product's value
does not need it.

**32. Should the agent predict cost before deploying?**
Eventually yes, as a warning ("this will create a new Render service"). Today it cannot, and
saying so is better than a confident guess.

**33. How do you handle a user who wants the agent to delete a project?**
It is deliberately not in the op vocabulary. Deletion stays a deliberate UI action — the cost
of a wrong deletion dwarfs the convenience.

**34. What's your stance on vendor lock-in for the user?**
The promise is the opposite: every artifact lives in accounts the user already controls, so
leaving ShipYard leaves the deployments intact. That is a product feature, and it constrains
what we can sell.
