# Futtatás konténerben: Docker Compose és Kubernetes

A szerver **stdio-n** beszél: nincs HTTP portja, az MCP kliens (Claude Desktop, Claude Code) indítja el
munkamenetenként egy paranccsal, és a szabványos bemeneten/kimeneten kommunikál vele. Ezért a minták
nem hálózati szolgáltatást futtatnak, hanem egy olyan parancsot adnak, amit a kliens elindíthat:

| Minta | A kliens ezt indítja | Az adatok helye |
| --- | --- | --- |
| [Docker Compose](docker-compose/) | `docker compose run --rm -T szamlazz-mcp` | `config` kötet + a gépeden egy PDF-mappa |
| [Kubernetes](kubernetes/) | `kubectl exec -i … deploy/szamlazz-mcp -- node dist/index.js` | PersistentVolumeClaim |

Mindkét esetben a konténer a nem privilegizált `node` felhasználóként (uid 1000), csak olvasható
gyökér-fájlrendszerrel fut. A cégek konfigurációja (`.szamlazz-mcp/companies.json`) a futások között
megmarad. Az első céget a `SZAMLAZZ_API_KEY` / `SZAMLAZZ_COMPANY_NAME` (/ `SZAMLAZZ_COMPANY_ID`)
változókból veszi fel, ha még nincs egy cég sem; a többit az `add_company` toollal adhatod hozzá.

## Docker Compose

```bash
cd examples/docker-compose
cp .env.example .env          # töltsd ki az API kulccsal és a cég nevével
mkdir -p Szamlak              # ide kerülnek a PDF-ek (Linuxon: sudo chown 1000:1000 Szamlak)
docker compose build
```

Kipróbálás (a szerver elindul és stdio-n vár; Ctrl+C-vel kilépsz):

```bash
docker compose run --rm -T szamlazz-mcp
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "szamlazz-hu": {
      "command": "docker",
      "args": [
        "compose", "--progress", "quiet",
        "-f", "/TELJES/UT/szamlazz-mcp/examples/docker-compose/compose.yaml",
        "run", "--rm", "-T", "szamlazz-mcp"
      ]
    }
  }
}
```

Claude Code:

```bash
claude mcp add szamlazz-hu -- docker compose --progress quiet -f /TELJES/UT/szamlazz-mcp/examples/docker-compose/compose.yaml run --rm -T szamlazz-mcp
```

- A `-T` kötelező: TTY-val a kimenet nem tiszta JSON-RPC.
- A `--progress quiet` elhallgattatja a konténer létrehozásáról szóló sorokat a kliens naplójában.
- A PDF-ek a gépeden a `Szamlak/{cégnév}/` mappába kerülnek; másik mappához a `.env`-ben állítsd be
  a `SZAMLAZZ_PDF_DIR`-t. A konténeren belül az útvonal `/home/node/Szamlak/...`.
- A konfigurációs kötet törlése (minden cég és kulcs elvész): `docker compose down -v`.

## Kubernetes

A minta egy `szamlazz-mcp` névtérbe telepít egy Deploymentet (1 replika), egy 1 GiB-os PVC-t és a
Secret-et. Service nincs, mert nincs port. A pod csak készenlétben áll; minden MCP munkamenet egy
`kubectl exec`-kel indított, külön `node` folyamat benne, amely megkapja a konténer környezetét
(a Secret-et és a `HOME=/data`-t, így a konfiguráció és a PDF-ek a PVC-n vannak).

1. Image a saját registrydbe (a repó gyökeréből):

   ```bash
   docker build -t REGISTRY/szamlazz-mcp:2.0.0 .
   docker push REGISTRY/szamlazz-mcp:2.0.0
   ```

   és a `kustomization.yaml` `images` részében írd át a `newName`-et `REGISTRY/szamlazz-mcp`-re.

2. Secret és telepítés:

   ```bash
   cp examples/kubernetes/secret.env.example examples/kubernetes/secret.env   # töltsd ki
   kubectl apply -k examples/kubernetes
   kubectl -n szamlazz-mcp rollout status deploy/szamlazz-mcp
   ```

   A `secret.env` nincs verziókezelve. A névtér a `restricted` Pod Security szintet kényszeríti ki,
   a pod ennek megfelel.

3. Kliens. **A `--kubeconfig`-ot (vagy az `env.KUBECONFIG`-ot) add meg kifejezetten**: az MCP kliensek
   nem adják tovább a shelled környezetét, így a `KUBECONFIG` változót sem.

   ```json
   {
     "mcpServers": {
       "szamlazz-hu": {
         "command": "kubectl",
         "args": [
           "--kubeconfig", "/Users/te/.kube/config",
           "exec", "-i", "-n", "szamlazz-mcp", "deploy/szamlazz-mcp",
           "--", "node", "dist/index.js"
         ]
       }
     }
   }
   ```

   ```bash
   claude mcp add szamlazz-hu -- kubectl --kubeconfig "$HOME/.kube/config" exec -i -n szamlazz-mcp deploy/szamlazz-mcp -- node dist/index.js
   ```

   A felhasználónak `pods/exec` jogosultság kell a névtérben. `-t` ne legyen, csak `-i`.

- PDF letöltése a podból:
  `kubectl -n szamlazz-mcp cp deploy/szamlazz-mcp:/data/Szamlak ./Szamlak` (vagy egy konkrét fájl).
- **Lemez nélküli mód**: a `deployment.yaml`-ben a `SMITHERY_HOSTED=1` sort bekapcsolva semmi nem kerül
  lemezre. Ekkor csak a Secret-ben megadott cég létezik, az `add_company` csak az adott munkamenetre
  szól, a PDF-ek pedig base64-ként jönnek vissza a válaszban. A PVC ilyenkor elhagyható.
- Egy munkamenet kb. 50–70 MiB memóriát használ; a `limits.memory: 512Mi` több párhuzamos munkamenetre elég.

Mindkét mintát egy valódi MCP klienssel ellenőriztük: Docker Compose (Docker Desktop) és
Kubernetes (k3s v1.36), Node 26-os image-dzsel.
