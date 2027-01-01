# Telegram — update post

Paste as-is. Plain Markdown, no client-specific syntax.

---

**crackagravity — yangilandi. Uch client, uch kvota, bitta port.**

Endi coding app'laringizning limitlarini boshqa ishlarga ishlatasiz. Uchtasini
ham ochdik:

• **Antigravity** — 37 model, Google akkaunt kvotasi
• **OpenCode** — 363 model, lokal servis (free + OpenRouter)
• **ChatGPT / Codex** — sizning Codex sessiyangiz, jonli katalog

Bitta kalit (`agy_…`), bitta quota panel, bitta localhost API. OpenAI
`chat/completions`, Claude `/v1/messages`, OpenAI Responses `/v1/responses` —
hammasi shu portda.

**Nima qildik: ularning tizimini teskari ochdik.**

Har client sizning kvotangizni o'zining "skafold"iga sarflaydi. O'lchab ko'rdik:

• Antigravity: `agy -p "hi"` = **21,830 prompt token**. 65,891 belgilik system
prompt, 14 tool deklaratsiyasi, har tool call uchun alohida "rater" so'rovi,
235 MB jarayon. Bu repo: **6–38 token**.

• OpenCode: ~30,500 belgilik harness prompt + har `AGENTS.md` `role: system`
bo'lib. 4,000 belgilik system xabari: odatdagi yo'lda **4,019 token**, bizda
**18 token**.

• ChatGPT / Codex: `instructions` bo'sh — preamble `input` ichida **to'rt
`developer` xabar** bo'lib keladi (29,439 + 5,411 + 2,160 + 271 belgi). 19,000
belgilik prefiks bilan ham, usiz ham: **12 token**. Ya'ni umuman bormaydi.

**Thinking budget — ko'rinmas cheklov ochildi.**

UI'dagi "low / medium / high" — bu shunchaki so'z. Simga chiqadigan narsa
**raqam**: `thinkingConfig.thinkingBudget`. Model ko'tarmagan so'z yuborsangiz
400 qaytaradi ("Thinking level MINIMAL is not supported for this model"). Shuning
uchun raqam yuboramiz. O'lchangan:

1024 → 153 thought token
8192 → 348
30000 → 1218

Bitta prompt, uch byudjet, uch haqiqiy o'lchov. Va `max_tokens` byudjetga qarab
avtomatik ko'tariladi — aks holda o'z javobingizni o'zingiz qisib qo'yardi.

**Fake model — katalog yolg'on gapiradi.**

`/v1/models` da to'rt xil slug bitta nom bilan turadi:

`gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-flash-thinking`,
`gemini-3.5-flash-lite` — hammasi **"Gemini 3.5 Flash Lite"**.

Slug 2.5 deydi, yorliq 3.5. Qaysi birini chaqirayotganingizni faqat slug
aytadi — shuning uchun model ID bilan ishlaymiz, chiroyli nom bilan emas.

**Quota panel endi yolg'on gapirmaydi.**

To'rt guruh, har biri o'z manbasidan:

• Gemini: `gemini-weekly`, `gemini-5h`
• Claude/GPT: `3p-weekly`, `3p-5h`
• OpenCode: free limit holati
• ChatGPT: 5h va haftalik oyna

O'qib bo'lmasa `unknown` deb yozadi. Soxta 100% yo'q — ishonchsiz raqam
raqamsizlikdan yomonroq.

**Halol cheklovlar:**

• Gemini'ning server tomonidagi content filter'i va model rad javoblari
o'zgarmagan — oddiy 200 bo'lib qaytadi. Bu filtrni chetlab o'tish emas.
• Windows kerak (credential store wincred).
• Har source uchun bir marta sign-in. Repo ko'chadi, akkauntlar ko'chmaydi.
• npm paketsiz, build'isiz, sirli binary'siz.

Kod, o'lchovlar va zaifliklar ro'yxati — README'da.

https://github.com/crackallergicaleinstein/crackagravity

---

## Qisqa versiya (comment / kanal)

crackagravity yangilandi: coding app'laringizning kvotasi endi oddiy localhost
API. Uch source — Antigravity (37 model), OpenCode (363), ChatGPT/Codex — bitta
kalit, bitta quota panel.

Ularning tizimini teskari ochdik: Antigravity 21,830 token skafold yuboradi,
bizda 6–38. OpenCode'ning 4,000 belgilik system xabari 4,019 token edi, bizda
18. Codex to'rt `developer` xabar (~37k belgi) yuboradi — bizda 0.

Thinking — so'z emas, raqam: 1024/8192/30000 → 153/348/1218 thought token,
o'lchangan. Va katalogdagi to'rt xil slug bitta "Gemini 3.5 Flash Lite" nomi
bilan turadi — model ID bilan ishlang.

https://github.com/crackallergicaleinstein/crackagravity

---

## Bitta qator (X / bio)

crackagravity: uch coding client'ning kvotasi — bitta localhost API.
Ularning promptlarini kesdik: 21,830 → 6–38 token. Thinking — so'z emas, raqam.
https://github.com/crackallergicaleinstein/crackagravity
