<p align="center">
  <img src="https://i.imgur.com/7c9S6ZL.png" width="160" alt="Cloudfriend logo" />
</p>

<h1 align="center">Cloudfriend</h1>

<p align="center"><em>A safer, faster, friendlier internet.</em></p>

Cloudfriend is an internet infrastructure and security platform designed as a human-centered alternative to Cloudflare. It brings encrypted DNS, content delivery and serverless computing together with **FriendCheck**, a human verification system built around a high five.

The two demos show the high five on Cloudflare’s homepage and its Turnstile product page.

![FriendCheck on the Cloudflare homepage. A visitor holds Cloudfriend’s raised hand and the page comes back into focus.](https://i.imgur.com/sbgMmH0.gif)

![FriendCheck on the Turnstile product page. Cloudfriend appears at the lower right and celebrates when the check is complete.](https://i.imgur.com/nUSbdKd.gif)

## FriendCheck

![Hold for a high five](https://i.imgur.com/D7B2mH8.png)

FriendCheck replaces a traditional CAPTCHA with a short interaction inside the page.

1. When a check begins, the page blurs slightly. Cloudfriend appears in the lower-right corner, raises a hand and waits.
2. The visitor presses and holds the open palm. **FriendSense** analyzes behavioral signals in real time to help distinguish human activity from automated traffic. Releasing early gives the visitor another chance.
3. Once verification succeeds, Cloudfriend celebrates and disappears. The page comes back into focus and the visitor can continue.

## Network protection

![Filter and encrypt](https://i.imgur.com/02tlZdW.png)

**FriendShield** uses AI-assisted traffic analysis to detect bots, filter malicious requests and mitigate distributed denial-of-service (DDoS) attacks.

**FriendQuantum** is designed to protect data in transit between network endpoints using post-quantum cryptography.

## DNS and delivery

![From lookup to cache](https://i.imgur.com/OnTQsvK.png)

**FriendDNS** resolves domain names through a fast, encrypted DNS service. Encryption protects queries in transit between the client and the resolver.

**FriendEdge** combines intelligent routing with a distributed content delivery network (CDN). When an edge location has a cached copy of the requested content, it can respond without fetching that content from the origin again.

## Edge operations

![Run and monitor](https://i.imgur.com/7G842gl.png)

**FriendCompute** lets developers run serverless functions at the network edge. A team can place request-handling logic close to the traffic it serves without provisioning its own application servers.

**FriendWatch** monitors the infrastructure in real time and can trigger automated mitigation when it detects a threat.

## Integrations

![Browser · SDK · Site](https://i.imgur.com/CiMMRD7.png)

| Integration | Who uses it | How it fits |
| --- | --- | --- |
| **Browser extension** | Individual users | Add Cloudfriend to their own browser. |
| **Developer SDK** | Application developers | Integrate FriendCheck into an application’s verification flow. |
| **Website integration** | Site operators | Embed the high five directly in a page and use Cloudfriend to deliver and protect site traffic. |