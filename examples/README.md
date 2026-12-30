# Futtatás konténerben: Docker Compose és Kubernetes

A szerver kétféleképpen futhat:

- **stdio** (`dist/index.js`, alapértelmezett): nincs HTTP portja, az MCP kliens (Claude Desktop, Claude Code)
  indítja el munkamenetenként egy paranccsal. Több cég kezelhető, a PDF-ek lemezre kerülnek.
- **webes mód** (`dist/http.js`): hosztolt szerver böngészős beállítóoldallal és OAuth mögötti `/mcp`
  végponttal, amit a claude.ai is elér. **Egyetlen cég** adható meg, az API kulcs titkosítva tárolódik,
  a PDF-ek base64-ként jönnek vissza.

| Minta | Mód | Hogyan éri el a kliens | Az adatok helye |
| --- | --- | --- | --- |
| [Webes mód](web/) | HTTP + OAuth | `https://…/mcp` (custom connector) | `data` kötet, titkosítva |
| [Docker Compose](docker-compose/) | stdio | `docker compose run --rm -T szamlazz-mcp` | `config` kötet + a gépeden egy PDF-mappa |
| [Kubernetes](kubernetes/) | stdio | `kubectl exec -i … deploy/szamlazz-mcp -- node dist/index.js` | PersistentVolumeClaim |

Mindkét esetben a konténer a nem privilegizált `node` felhasználóként (uid 1000), csak olvasható
gyökér-fájlrendszerrel fut. A cégek konfigurációja (`.szamlazz-mcp/companies.json`) a futások között
megmarad. Az első céget a `SZAMLAZZ_API_KEY` / `SZAMLAZZ_COMPANY_NAME` (/ `SZAMLAZZ_COMPANY_ID`)
változókból veszi fel, ha még nincs egy cég sem; a többit az `add_company` toollal adhatod hozzá.

## Webes mód: beállítás böngészőből

```bash
cd examples/web
cp .env.example .env     # SZAMLAZZ_MASTER_KEY (openssl rand -base64 32) és BASE_URL
docker compose up -d --build
docker compose logs szamlazz-mcp-web | grep Beállítókód
```

1. Nyisd meg a `BASE_URL`-t a böngészőben. Add meg a naplóban látott **beállítókódot**, a cég nevét, a
   Számla Agent API kulcsot és egy legalább 12 karakteres **admin jelszót**. A beállítókód azért kell, hogy
   egy frissen telepített, már elérhető szervert ne foglalhasson le elsőként valaki más. A
   `SZAMLAZZ_SETUP_CODE` változóval saját kód adható meg: ilyenkor a mezőbe azt kell beírni, és a
   naplóba nem kerül ki (csak annyi, hogy a szerver beállításra vár). A kód nem kapcsolható ki.
2. Claude-ban: *Beállítások → Connectorok → Egyéni connector hozzáadása*, URL: `https://…/mcp` (az oldal
   kiírja). Csatlakozáskor a szerver bejelentkezőoldala az admin jelszót kéri. Claude Code-ban:
   `claude mcp add --transport http szamlazz-hu https://…/mcp`.
3. Mentés után az oldal már csak az **Asszisztens csatlakoztatása** részt mutatja (az MCP URL-t). A cég
   adatai nem tekinthetők meg, és utólag nem adható meg új API kulcs, nem cserélhető az admin jelszó, és nem
   törölhető semmi a felületről. Új adatokhoz a szerveren kell újrakezdeni: töröld a `data` kötetet
   (`docker compose down -v`, vagy a `SZAMLAZZ_DATA_DIR`-ben a `state.json`-t), indítsd újra, és állítsd be
   újra a naplóban látott beállítókóddal.

**Mit hol tárol:** a `state.json` (0600, a `data` köteten) a cég adatait (név, azonosító, API kulcs)
AES-256-GCM-mel titkosítva, az admin jelszót scrypt hash-ként, az OAuth tokeneket és kódokat SHA-256
hash-ként tartalmazza. A titkosító kulcs (`SZAMLAZZ_MASTER_KEY`) nincs a köteten: tedd külön secret-be
(Docker/K8s secret, a hosting szolgáltató titkai). Ha a kulcs nem egyezik a mentéskor használttal, a szerver
nem indul el, és ezt a naplóba írja. Ha a kulcs elveszett, a `data` kötetet törölve a beállítás újrakezdhető.

**HTTPS:** a szerver sima HTTP-t beszél, a claude.ai viszont csak HTTPS-en csatlakozik. Tedd reverse proxy
mögé, pl. Caddy-vel (`Caddyfile`):

```
szamla.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

A `BASE_URL` a proxy nyilvános címe legyen. A szerver egy proxy-ugrást bízik meg (`X-Forwarded-For`); a
hibás jelszavak korlátja címenként 5, a teljes szerverre 15 percenként 20.

**Korlátok:** egy példányban fusson (a `state.json`-t egy folyamat írja). Mesterkulcs-csere nincs beépítve:
új kulcshoz töröld az adatokat, és állítsd be újra.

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

A stdio mintákat egy valódi MCP klienssel ellenőriztük: Docker Compose (Docker Desktop) és
Kubernetes (k3s v1.36), Node 26-os image-dzsel; a webes módot a teszteken (`web-app.test.ts`: beállítás,
OAuth, MCP, és hogy beállítás után semmi nem módosítható) és a compose mintán keresztül.
