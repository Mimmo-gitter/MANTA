# Production Host gVisor (`runsc`) & Seccomp Sandbox Runtime Guide (`TASK-409-1`)

> **Related Contracts:** [`docs/sandbox-execution-security-contract.md`](./sandbox-execution-security-contract.md) | [`sandbox/Dockerfile`](../sandbox/Dockerfile) | [`sandbox/seccomp/manta-sandbox-seccomp.json`](../sandbox/seccomp/manta-sandbox-seccomp.json)

---

## 1. Installing & Configuring gVisor (`runsc`) on Ubuntu LTS (Azure VM)

Azure VMs without nested virtualization (`KVM`) run gVisor cleanly using the **`systrap`** platform (`--platform=systrap`, default in modern `runsc`), requiring zero hypervisor nesting.

```bash
# 1. Install runsc + containerd shim from the official gVisor apt repository
sudo apt-get update
sudo apt-get install -y apt-transport-https ca-certificates curl gnupg
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
  | sudo tee /etc/apt/sources.list.d/gvisor.list > /dev/null
sudo apt-get update && sudo apt-get install -y runsc

# 2. Register runsc in /etc/docker/daemon.json with systrap platform (Azure VM compatible)
sudo tee /etc/docker/daemon.json > /dev/null <<'EOF'
{
  "runtimes": {
    "runsc": {
      "path": "/usr/bin/runsc",
      "runtimeArgs": [
        "--platform=systrap"
      ]
    }
  }
}
EOF

sudo systemctl restart docker
```

Verify Docker recognizes `runsc`:

```bash
docker info --format '{{json .Runtimes}}'
bash ~/apps/manta/sandbox/scripts/verify_host_sandbox_runtime.sh "$SANDBOX_IMAGE_DIGEST"
```

---

## 2. Production `backend/.env.prod` Configuration (`@sha256` Digest Pin)

1. Obtain the immutable digest printed by `.github/workflows/deploy.yml` (`Export pinned sandbox digest`) or run:
   ```bash
   bash sandbox/scripts/build_and_pin.sh --push \
     --repo ghcr.io/mimmo-gitter/manta-sandbox-python \
     --tag "$(git rev-parse HEAD)"
   ```
2. Set in `~/apps/manta/backend/.env.prod`:
   ```env
   SANDBOX_RUNTIME=runsc
   SANDBOX_ALLOW_DOCKER_FALLBACK=false
   SANDBOX_IMAGE_DIGEST=ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:<64-lowercase-hex>
   SANDBOX_SECCOMP_PROFILE=/sandbox/seccomp/manta-sandbox-seccomp.json
   SANDBOX_TIMEOUT_SECONDS=120
   SANDBOX_DOCKER_HOST=tcp://docker-socket-proxy:2375
   SANDBOX_WORKSPACE_ROOT=/var/lib/manta-sandbox-workspaces
   ```

---

## 3. Documented Seccomp Fallback (When Host/Kernel Restricts `runsc`)

If the host environment disables `ptrace`/`systrap` or kernel policies prevent `runsc` from booting ephemeral containers, `EphemeralSandboxRunner` enforces fail-closed security unless explicitly switched to the hardened `runc` + allowlist seccomp fallback:

```env
SANDBOX_RUNTIME=runsc
SANDBOX_ALLOW_DOCKER_FALLBACK=true
SANDBOX_SECCOMP_PROFILE=/sandbox/seccomp/manta-sandbox-seccomp.json
```

Under fallback mode, `EphemeralSandboxRunner` still enforces:
- `--security-opt seccomp=/sandbox/seccomp/manta-sandbox-seccomp.json` (default-deny `SCMP_ACT_ERRNO`, `clone` namespace mask `0x7E020080`, `clone3` -> `ENOSYS`)
- `--network none`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, `--ipc none`, `--user 65534:65534`, `--pids-limit 128`, `--memory 512m`, `--cpus 1.0`, `120s` hard timeout kill.

Confirm fallback enforcement with:

```bash
bash ~/apps/manta/sandbox/scripts/verify_host_sandbox_runtime.sh "$SANDBOX_IMAGE_DIGEST"
```
