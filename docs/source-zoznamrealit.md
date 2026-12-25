# zoznamrealit.sk — опис джерела

Перевірено 2026-12-25. Адаптер — `src/sources/zoznamrealit.ts`, тести — `tests/zoznamrealit.test.ts`.
Сторінки — звичайний HTML без JavaScript; дані беруться з розмітки.

## robots.txt

`Allow: /`, заборонено лише `/*sledovat=` і `/pdf*`. Ні туди, ні туди агент не ходить.

## Пошук

- Адреса: `https://www.zoznamrealit.sk/reality?ref=qs&q=<фільтр>`; друга сторінка — `/reality/1/?ref=qs&q=<фільтр>`, третя — `/reality/2/…`.
- Фільтр (`zoznamrealitQuery` у `src/cities.ts`) — частини через `|` (в адресі `%7C`):
  `okres-poprad`, `druh-1-izbovy-byt` / `druh-2-izbovy-byt` / `druh-3-izbovy-byt` / `druh-rekreacny-apartman`, `typ-prenajom`,
  `cenaod-300`, `cenado-800`. Щоб дізнатись значення для іншого міста — виконати пошук на сайті й узяти `q` з адресного рядка.
- `okres-poprad` — увесь округ (Svit, Vysoké Tatry); далекі оголошення відсіює аналіз тексту.
- До 30 карток на сторінці. Загальної кількості немає; чи є ще сторінка — `<link rel="next">`.
- Незрозуміла адреса → редирект на головну, де оголошення з усієї країни: адаптер вважає це помилкою.
- У вибірку потрапляють і оголошення без ціни («Cena v RK»), незалежно від `cenado`.

Картка — `.top-seller-list__item`:

| Поле | Селектор |
|---|---|
| адреса, назва | `a.top-seller-list__item-headline` (ID — число в кінці адреси) |
| ціна | `.top-seller-list__item-price` («640 €», «440 €/mes.», «Cena v RK») |
| місце | `.top-seller-list__item-location` («Poprad / Štúrova») |
| мініатюра | `img.top-seller-list__item-image` (`/fotky/400x330/…/<ID>_….jpg`) |

## Сторінка оголошення

| Поле | Де |
|---|---|
| назва | `.detail__description h1` |
| ціна | `.detail__info-price` — у тому самому вигляді, що на картці; примітка «+energie» — `small` у `.detail__info-price-box` |
| параметри | `.detail__property` і `.detail-detailed-information__table`; «nie» пропускається — це типове значення |
| опис | **перший** `.detail-content__text`; другий — згенерований сайтом текст про вулицю |
| дата | `datePosted` у JSON-LD |
| фото | `a[href^="/fotky/"]`, файл починається з ID (1920 px, той самий хост) |

Опис у JSON-LD обрізаний — не використовувати.

## Видалені

Оголошення, якого немає, → `301` на `https://www.zoznamrealit.sk/` (HEAD відповідає так само). Інший slug з тим самим
ID → `301` на правильну адресу. Будь-який інший редирект про долю оголошення нічого не каже.
Перевірено на неіснуючих ID; справжнього щойно видаленого оголошення ще не траплялось.

## Перетин з іншими сайтами

Більшість оголошень Попрада є й на bazos чи nehnutelnosti з тим самим текстом — їх прибирає `findTwin` (`src/dedup.ts`).
