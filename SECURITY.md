# Security

Please report a security problem [privately on GitHub](https://github.com/jaredglaser/homelab-manager/security/advisories/new), not in an issue, a discussion or a pull request.

Please include:

- the version of Homelab Manager and of the agent
- how to repeat the problem
- what someone could do with it

Only the [latest release](https://github.com/jaredglaser/homelab-manager/releases/latest) gets fixes.

Homelab Manager is made for a home network, not for the internet. `AUTH_DISABLED=true` turns off sign-in, so anyone who can reach the app can control it. That is intended and not a security problem.
