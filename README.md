# Seznam přání

Jednoduchý web se seznamem dárků pro rodinu a přátele. Běží zdarma na Cloudflare (Workers + databáze D1).

- **Hosté** otevřou odkaz profilu, zadají heslo a uvidí jen dárky, které jsou pro jejich roli. Hesla a viditelnost hlídá server, takže rodina dárky „jen pro manželku“ do prohlížeče vůbec nedostane.
- **Rezervace:** host dárek zarezervuje a ostatní uvidí jen „Rezervováno“. Rezervaci jde zrušit odkudkoli po přihlášení heslem (např. z mobilu i počítače).
- **Složíme se:** u dražších dárků se může přidat víc lidí. U sbírky jsou vidět jména a částky účastníků a kdokoli přihlášený může příspěvek odebrat. Kontakt na zakladatele vidí jen ti, kdo se zapojili.
- **Překvapení:** správa rezervace neukazuje. Upozorní vás jen tehdy, když chcete smazat (nebo změnit typ) dárku, který už někdo rezervoval.
- **Profily:** hlavní správce zakládá profily (vy, manželka, děti). Každý profil se přihlásí jménem a heslem, při prvním přihlášení si heslo změní a spravuje si vlastní dárky, role a hesla pro hosty. Ostatní profily do jeho seznamu nevidí.
- **Odkaz pro každý profil:** každý profil má vlastní náhodný odkaz (`…/p/xY3…`). Heslo pro hosty platí jen s odkazem svého profilu, takže hesla jiných profilů nejde zjistit ani použít. Host, který dostal odkazy od víc lidí, se přihlásí na každém a pak vidí všechny seznamy najednou.
- U dárku můžete vyplnit popis, odkaz do obchodu, slevový kód, cenu a nahrát vlastní fotku. Fotku prohlížeč před nahráním zmenší.

## Adresy

| Stránka | Adresa |
|---|---|
| Pro hosty | odkaz profilu, např. `https://darky.<váš-subdoménový-název>.workers.dev/p/xY3abc…` (najdete ho ve správě) |
| Správa | `https://darky.<váš-subdoménový-název>.workers.dev/admin` |

## Nasazení na Cloudflare (jednou, asi 10 minut)

1. Založte si zdarma účet na [dash.cloudflare.com](https://dash.cloudflare.com/sign-up). Platební kartu nepotřebujete.
2. V levém menu otevřete **Compute (Workers) → Workers & Pages** a klikněte na **Create** (Vytvořit).
3. Zvolte **Import a repository** (Importovat repozitář), propojte GitHub a vyberte repozitář **darky**.
4. Nastavení nechte, jak je (příkaz pro nasazení `npx wrangler deploy`), a klikněte na **Deploy**. Cloudflare při prvním nasazení sám založí databázi D1.
5. Až nasazení doběhne, otevřete Worker **darky** → **Settings → Variables and Secrets** → **Add**:
   - Type: **Secret**, Name: `ADMIN_PASSWORD`, Value: vaše heslo správce (aspoň 10 znaků, nikomu ho nedávejte).
6. Otevřete adresu `…workers.dev/admin`, přihlaste se jménem `admin` a heslem správce a pokračujte níže.

Tabulky v databázi si web vytvoří sám při první návštěvě. Každá další změna v repozitáři (větev `main`) se na Cloudflare nasadí automaticky.

**Když nasazení skončí chybou kvůli databázi:** v Cloudflare otevřete **Storage & Databases → D1**, vytvořte databázi `darky` a zkopírujte její **Database ID**. Pak na GitHubu v souboru `wrangler.jsonc` doplňte pod `"database_name": "darky"` řádek `"database_id": "…zkopírované ID…"` (nezapomeňte na čárku za předchozím řádkem) a uložte. Nasazení se spustí znovu samo.

## První nastavení ve správě

1. **Hlavní správce** (jméno `admin` + `ADMIN_PASSWORD`) založí profily: jméno pro hosty (např. „Petr“), přihlašovací jméno (např. `petr`) a první, dočasné heslo. Profil si ho při prvním přihlášení musí změnit. Kdo heslo zapomene, tomu správce nastaví nové dočasné.
2. **Každý profil** se přihlásí na `/admin` svým jménem a heslem a:
   - na záložce **Role a hesla pro hosty** si nastaví hesla, například:

     | Pro koho | Heslo | Role |
     |---|---|---|
     | Manželka | (vymyslete) | Manžel/manželka |
     | Rodina | (vymyslete) | Rodina |
     | Přátelé | (vymyslete) | Přátelé |

   - na záložce **Dárky** přidá dárky a u každého zaškrtne, **kdo ho uvidí**.
3. Pošlete rodině a přátelům **odkaz pro hosty** (najdete ho na záložce „Role a hesla pro hosty“) a jejich heslo. Když odkaz někomu uteče, vytvořte nový: starý přestane platit.

Když heslo změníte, všichni, kdo ho používali, se odhlásí a musí zadat nové.

**Převod z dřívější verze:** dosavadní osoby se samy změnily na profily (přihlašovací jméno = jméno malými písmeny). Dosavadní role a hesla pro hosty dostal první profil, ostatní profily mají kopie rolí. Profil, který neměl heslo pro správu, nemá heslo vůbec: hlavní správce mu ho nastaví. Každý profil dostal náhodný odkaz pro hosty, ten je potřeba hostům poslat (stará adresa bez odkazu už k přihlášení nestačí).

## Bezpečnost

- Viditelnost dárků, fotek i rezervací kontroluje server podle hesla. Fotky dárků, které role nevidí, nejdou stáhnout ani přes přímý odkaz.
- Po 10 špatných pokusech o heslo se přihlášení z dané adresy na 15 minut zablokuje.
- Hesla profilů jsou uložená jen jako bezpečný otisk (PBKDF2). Hesla pro hosty jsou v databázi uložená čitelně, abyste je ve správě viděli a mohli je rozeslat. Nepoužívejte je proto jinde.
- Stránky nejsou indexované vyhledávači (`noindex`).

## Pro vývojáře

```bash
npm install
cp .dev.vars.example .dev.vars   # a vyplňte heslo správce
npm run dev                      # http://localhost:8787 a /admin
```

Test API (při běžícím `npm run dev` s `ADMIN_PASSWORD=spravce-test-123` a prázdnou databází): `node test/api.test.mjs`

Struktura: `src/worker.js` (server a API), `src/schema.js` (tabulky), `public/` (stránka pro hosty `index.html`, správa `admin.html`, společné `style.css` a `common.js`).
