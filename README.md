# Seznam přání

Jednoduchý web se seznamem dárků pro rodinu a přátele. Běží zdarma na Cloudflare (Workers + databáze D1).

- **Hosté** zadají heslo a uvidí jen dárky, které jsou pro jejich roli. Hesla a viditelnost hlídá server, takže rodina dárky „jen pro manželku“ do prohlížeče vůbec nedostane.
- **Rezervace:** host dárek zarezervuje a ostatní uvidí jen „Rezervováno“. Rezervaci jde zrušit odkudkoli po přihlášení heslem (např. z mobilu i počítače).
- **Složíme se:** u dražších dárků se může přidat víc lidí. U sbírky jsou vidět jména a částky účastníků a kdokoli přihlášený může příspěvek odebrat. Kontakt na zakladatele vidí jen ti, kdo se zapojili.
- **Překvapení:** správa rezervace neukazuje. Upozorní vás jen tehdy, když chcete smazat (nebo změnit typ) dárku, který už někdo rezervoval.
- **Víc seznamů:** každá osoba (vy, manželka, děti) má svůj seznam. Heslo, které patří některé osobě, jí její vlastní seznam nezobrazí.
- U dárku můžete vyplnit popis, odkaz do obchodu, slevový kód, cenu a nahrát vlastní fotku. Fotku prohlížeč před nahráním zmenší.

## Adresy

| Stránka | Adresa |
|---|---|
| Pro hosty | `https://darky.<váš-subdoménový-název>.workers.dev/` |
| Správa | `https://darky.<váš-subdoménový-název>.workers.dev/admin` |

## Nasazení na Cloudflare (jednou, asi 10 minut)

1. Založte si zdarma účet na [dash.cloudflare.com](https://dash.cloudflare.com/sign-up). Platební kartu nepotřebujete.
2. V levém menu otevřete **Compute (Workers) → Workers & Pages** a klikněte na **Create** (Vytvořit).
3. Zvolte **Import a repository** (Importovat repozitář), propojte GitHub a vyberte repozitář **darky**.
4. Nastavení nechte, jak je (příkaz pro nasazení `npx wrangler deploy`), a klikněte na **Deploy**. Cloudflare při prvním nasazení sám založí databázi D1.
5. Až nasazení doběhne, otevřete Worker **darky** → **Settings → Variables and Secrets** → **Add**:
   - Type: **Secret**, Name: `ADMIN_PASSWORD`, Value: vaše heslo správce (aspoň 10 znaků, nikomu ho nedávejte).
6. Otevřete adresu `…workers.dev/admin`, přihlaste se heslem správce a pokračujte níže.

Tabulky v databázi si web vytvoří sám při první návštěvě. Každá další změna v repozitáři (větev `main`) se na Cloudflare nasadí automaticky.

**Když nasazení skončí chybou kvůli databázi:** v Cloudflare otevřete **Storage & Databases → D1**, vytvořte databázi `darky` a zkopírujte její **Database ID**. Pak na GitHubu v souboru `wrangler.jsonc` doplňte pod `"database_name": "darky"` řádek `"database_id": "…zkopírované ID…"` (nezapomeňte na čárku za předchozím řádkem) a uložte. Nasazení se spustí znovu samo.

## První nastavení ve správě

1. Záložka **Osoby a hesla → Osoby a jejich seznamy:** přidejte sebe (např. „Petr“). Později můžete přidat manželku nebo děti.
2. **Hesla pro hosty:** přidejte tři hesla, například:

   | Pro koho | Heslo | Role | Je to jedna z osob? |
   |---|---|---|---|
   | Manželka | (vymyslete) | Manžel/manželka | Ne (Až bude mít manželka svůj seznam, vyberte ji, ať nevidí svoje rezervace.) |
   | Rodina | (vymyslete) | Rodina | Ne |
   | Přátelé | (vymyslete) | Přátelé | Ne |

3. Na záložce se svým jménem přidejte dárky. U každého zaškrtněte, **kdo ho uvidí**. Dárek jen pro manželku tedy bude mít zaškrtnutou jen roli „Manžel/manželka“.
4. Pošlete rodině a přátelům adresu webu a jejich heslo.

Když heslo změníte, všichni, kdo ho používali, se odhlásí a musí zadat nové.

## Bezpečnost

- Viditelnost dárků, fotek i rezervací kontroluje server podle hesla. Fotky dárků, které role nevidí, nejdou stáhnout ani přes přímý odkaz.
- Po 10 špatných pokusech o heslo se přihlášení z dané adresy na 15 minut zablokuje.
- Hesla pro hosty jsou v databázi uložená čitelně, abyste je ve správě viděli a mohli je rozeslat. Nepoužívejte je proto jinde.
- Stránky nejsou indexované vyhledávači (`noindex`).

## Pro vývojáře

```bash
npm install
cp .dev.vars.example .dev.vars   # a vyplňte heslo správce
npm run dev                      # http://localhost:8787 a /admin
```

Test API (při běžícím `npm run dev` s `ADMIN_PASSWORD=spravce-test-123` a prázdnou databází): `node test/api.test.mjs`

Struktura: `src/worker.js` (server a API), `src/schema.js` (tabulky), `public/` (stránka pro hosty `index.html`, správa `admin.html`, společné `style.css` a `common.js`).
