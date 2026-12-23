# Product Requirements Document (PRD): Mencegah Kebocoran

**Nama Produk:** Mencegah Kebocoran  
**Versi:** 1.2  
**Tanggal:** 24 Desember 2026  
**Status:** Draft Siap Pengembangan  
**Cakupan Integrasi Awal (MVP):** Bank BCA (Tabungan/Giro & Kartu Kredit/Paylater) + ShopeePay (Saldo & SPayLater)  
**Arsitektur Utama:** Rust Backend API (`axum` + PostgreSQL) + Web Dashboard + Mobile Companion App (Android/iOS)

---

## 1. Ringkasan Eksekutif & Tujuan Produk

**Mencegah Kebocoran** adalah aplikasi pencatat keuangan rumah tangga (*kakeibo*) dan manajemen aset pribadi yang mengadaptasi pengalaman inti **Money Forward ME** untuk ekosistem keuangan Indonesia. Pada fase awal, pengembangan difokuskan secara tajam pada dua sumber keuangan harian utama pengguna: **Bank BCA** (`myBCA` / `BCA mobile` / `KlikBCA`) dan **ShopeePay** (termasuk pembedaan saldo *e-wallet* vs. kewajiban SPayLater), sebelum diperluas ke bank dan *e-wallet* lain melalui arsitektur *parser* modular.

Karena institusi keuangan di Indonesia belum menyediakan Open Banking API publik yang terbuka bebas untuk aplikasi personal, produk ini menggantikan mekanisme agregasi akun Jepang dengan **4 jalur *data ingestion***: input manual + *scan* struk (OCR), import mutasi CSV/PDF e-Statement BCA, *auto-parse* email notifikasi transaksi, serta *listener* notifikasi Android *real-time*.

### Tujuan Utama
- **Otomatisasi pencatatan BCA & ShopeePay tanpa friksi:** Mengurangi input manual harian lewat tangkapan notifikasi Android *real-time*, email konfirmasi, dan import mutasi bulanan.
- **Rekonsiliasi transfer internal otomatis:** Menyatukan transaksi *top-up* ShopeePay dari BCA (atau tarik saldo ShopeePay ke BCA) sebagai satu mutasi `transfer`, bukan `expense` + `income` ganda.
- **Satu sumber kebenaran kekayaan bersih:** Menggabungkan saldo BCA, saldo ShopeePay, tunai, kewajiban kartu kredit/SPayLater, dan aset investasi dalam satu *ledger*.
- **Privasi & kontrol penuh (*Privacy-First*):** Data keuangan disimpan di server milik sendiri (*self-hostable*) atau *cloud* privat dengan enkripsi ketat tanpa pernah menyimpan PIN, m-PIN, atau kredensial *mobile banking*.

---

## 2. Target Pengguna & Persona

| Persona | Profil | Kebutuhan Utama |
| :--- | :--- | :--- |
| **Individu Multi-Akun (Fokus Awal: BCA + ShopeePay)** | Pengguna yang memakai BCA untuk gaji, transfer, tagihan, dan tabungan, serta ShopeePay untuk QRIS harian, ShopeeFood, dan belanja *online*. | Ingin seluruh transaksi BCA & ShopeePay tercatat otomatis, *top-up* antar keduanya tidak dianggap pengeluaran, dan arus kas bulanan terlihat jelas dalam satu dashboard. |
| **Pengguna Berpasangan / Rumah Tangga (Fase Lanjutan)** | Pasangan yang ingin memantau biaya hidup bersama sambil tetap menjaga privasi rekening pribadi (mengadaptasi fitur *Share Board* / ふたりで見える化). | Memilih rekening tertentu untuk dibagikan agar jelas siapa membayar apa, kapan, dan berapa, tanpa mengekspos saldo pribadi. |

---

## 3. Spesifikasi Integrasi Fase Awal: Bank BCA & ShopeePay

### 3.1 Bank BCA (`myBCA` / `BCA mobile` / `KlikBCA`)
- **Jalur Import Mutasi (CSV & PDF e-Statement):**
  - Mendukung unggah PDF **e-Statement bulanan** dari `myBCA` atau `KlikBCA Individual` (Tabungan/Giro dan Kartu Kredit/Paylater BCA) serta file CSV mutasi `KlikBCA`.
  - Mendukung PDF terproteksi *password* (password hanya digunakan di RAM saat dekripsi *parsing*, tidak pernah disimpan di database atau log).
  - Menangani baris mutasi multi-baris khas BCA (mis. `TRSF E-BANKING DB`, `QRIS`, `BI-FAST`, `DEBIT CARD`, `BUNGA`, `BIAYA ADM`) termasuk penanda arah transaksi (`DB` / `CR`) dan normalisasi format angka (`1.250.000,00` maupun `1,250,000.00`).
- **Jalur Notifikasi Android (`NotificationListenerService`):**
  - *Package whitelist*: `com.bca.mybca.omni.android` (**myBCA**) dan `com.bca` (**BCA mobile**).
  - Mengekstrak nominal, jenis transaksi (transfer masuk/keluar, QRIS, Virtual Account, pembayaran tagihan), *merchant*/tujuan, dan waktu kejadian.
- **Jalur Email Parser:**
  - Memindai email notifikasi transaksi resmi dari domain BCA (termasuk notifikasi transaksi myBCA/Kartu Kredit dan *billing statement* bulanan).

### 3.2 ShopeePay (Aplikasi ShopeePay & Shopee)
- **Pemisahan Tipe Akun:**
  - **Saldo ShopeePay** dimodelkan sebagai `ewallet` (aset likuid).
  - **SPayLater** (jika dipakai) dimodelkan sebagai `credit_card` / `liability` (kewajiban) agar pemakaian QRIS/belanja via SPayLater tercatat sebagai pengeluaran saat transaksi dan pelunasannya dari BCA/ShopeePay tercatat sebagai `transfer` pelunasan utang.
- **Jalur Notifikasi Android (`NotificationListenerService`):**
  - *Package whitelist*: `com.shopeepay.id` (**ShopeePay – Dompet Serba Bisa**) dan opsional `com.shopee.id` (untuk notifikasi transaksi ShopeePay/SPayLater dari aplikasi Shopee utama, dengan filter ketat agar notifikasi promo/iklan langsung dibuang).
  - Jenis transaksi yang diparsing: pembayaran QRIS (*merchant* + nominal), isi saldo (*top-up*), kirim uang ke bank/sesama, beli pulsa/tagihan PLN, cashback/refund, dan pembayaran ShopeeFood.
- **Jalur Email & Input Manual/OCR:**
  - Memindai email bukti transaksi/pembayaran resmi dari Shopee/ShopeePay bila tersedia, ditambah *scan* struk OCR untuk pengeluaran tunai atau struk fisik.

### 3.3 Aturan Rekonsiliasi Transfer Internal (BCA ↔ ShopeePay)
- **Kasus Top-Up BCA ke ShopeePay:** Ketika muncul transaksi keluar di BCA yang mengandung pola Virtual Account ShopeePay (mis. `SHOPEEPAY` / kode VA ShopeePay) dan dalam jendela waktu `±30 menit` muncul transaksi masuk di ShopeePay dengan nominal sama (atau selisih biaya admin Rp1.000 jika ada), sistem otomatis memasangkan keduanya menjadi satu entri `transfer` dari akun **BCA → ShopeePay** (dengan biaya admin opsional dicatat otomatis di kategori `Biaya Admin Bank`).
- **Kasus Tarik Saldo / Kirim Uang ShopeePay ke BCA:** Pasangan transaksi keluar dari ShopeePay dan transaksi masuk ke BCA dalam jendela waktu `±30 menit` dengan nominal identik otomatis diklasifikasikan sebagai `transfer` dari **ShopeePay → BCA**.

---

## 4. Pemetaan Fitur: Money Forward ME vs. Cakupan Produk Ini

| Pilar Money Forward ME | Fitur Referensi | Implementasi di Produk Ini | Fase |
| :--- | :--- | :--- | :--- |
| **Arus Kas (*Kakeibo*)** | Pencatatan otomatis, kalender pengeluaran harian, grafik kategori, *budgeting* + prediksi pengeluaran. | *Core Ledger*, tampilan kalender, *pie/bar chart* kategori, anggaran bulanan per kategori dengan proyeksi *burn rate*. | Fase 1 |
| **Agregasi Akun** | Integrasi otomatis ke 2.434 layanan keuangan Jepang. | Fase awal: **Bank BCA & ShopeePay** via CSV/PDF e-Statement, Android Notification Listener, Email Parser, dan Manual/OCR; ekspansi bank lain lewat `trait BankParser`. | Fase 1–3 |
| **Scan Struk (OCR)** | Foto struk untuk transaksi tunai & auto-kategorisasi item. | Kamera struk di Mobile App yang mengirim gambar ke endpoint OCR/Vision LLM untuk ekstraksi *merchant*, tanggal, dan total. | Fase 2 |
| **Manajemen Aset** | Total *net worth*, grafik tren (1/3/6/12+ bulan), diagram komposisi aset, pemisahan kas vs. kripto, grup akun kustom. | *Daily asset snapshots*, grafik tren tanpa batas periode, diagram alokasi aset, serta grup akun kustom (*Personal*, *Darurat*, *Investasi*). | Fase 1 |
| **Portofolio Investasi** | Daftar kepemilikan (saham, reksa dana, obligasi, kripto), harga perolehan rata-rata, perubahan harian (*day-over-day*). | Modul *holdings* dengan pencatatan unit, *average buy price*, *unrealized P&L*, dan pembaruan harga pasar berkala/manual. | Fase 3 |
| **Notifikasi Pintar** | Peringatan transaksi besar, tagihan kartu kredit, potensi saldo kurang sebelum autodebit, *budget breach*, poin kedaluwarsa. | *Alert engine* untuk transaksi di atas ambang batas, pengingat jatuh tempo Kartu Kredit BCA/SPayLater, peringatan batas anggaran, dan saldo minim. | Fase 4 |
| **Laporan & Analisis** | Laporan mingguan (biaya tetap vs. variabel), laporan bulanan, simulasi *life plan*. | Ringkasan mingguan otomatis (*fixed vs. variable*), laporan bulanan, dan proyeksi kekayaan bersih sederhana. | Fase 4 |
| **Keuangan Berpasangan** | *Share Board* selektif per rekening, tampilan pengeluaran bersama, grafik aset gabungan. | *Shared Workspace* berbasis undangan dengan kontrol visibilitas per akun (akun pribadi tetap tersembunyi). | Fase 4+ |
| **Ekspor Data** | Ekspor riwayat transaksi ke CSV. | Ekspor transaksi & laporan ke CSV/JSON kapan saja tanpa *lock-in*. | Fase 1 |

---

## 5. Persyaratan Fungsional (*Functional Requirements*)

### 5.1 Manajemen Akun, Grup & *Core Ledger*
- **FR-01 (Multi-Account):** Pengguna dapat membuat dan mengelola akun dengan tipe: `cash`, `bank` (BCA), `ewallet` (ShopeePay), `credit_card` (Kartu Kredit BCA / SPayLater), `investment`, dan `loan/liability`.
- **FR-02 (Multi-Mata Uang Dasar):** Mendukung `IDR` sebagai mata uang default dengan dukungan pencatatan mata uang asing (mis. `USD`, `JPY`, `SGD` seperti Poket Valas BCA) yang dikonversi ke `IDR` untuk kalkulasi *net worth*.
- **FR-03 (Tipe Transaksi & Transfer):** Mendukung `income`, `expense`, dan `transfer` (termasuk pasangan otomatis *top-up* BCA ↔ ShopeePay dan pelunasan Kartu Kredit BCA / SPayLater).
- **FR-04 (Grup Akun Kustom):** Pengguna dapat mengelompokkan akun (mis. "Operasional Harian", "Dana Darurat", "Investasi") dan memfilter dashboard per grup.
- **FR-05 (Split Transaction):** Satu transaksi dapat dipecah ke beberapa kategori.

### 5.2 Pipeline 4 Jalur *Data Ingestion* & Deduplikasi
- **FR-06 (Manual & Scan Struk OCR):** Form input cepat di Mobile & Web; foto struk dikirim ke endpoint OCR/Vision LLM untuk menghasilkan draf `{ merchant, occurred_at, total_amount, line_items[] }` dengan layar konfirmasi sebelum simpan.
- **FR-07 (Import Mutasi CSV & PDF e-Statement BCA):** *Drag-and-drop* CSV KlikBCA atau PDF e-Statement myBCA/KlikBCA; mendukung input *password* PDF secara *transient* di RAM; menampilkan *Import Preview* dengan status `Baru`, `Duplikat`, `Transfer Terdeteksi`, atau `Perlu Review`.
- **FR-08 (Android Notification Listener *Real-Time*):**
  - Hanya memantau *package* dalam *whitelist* (`com.bca.mybca.omni.android`, `com.bca`, `com.shopeepay.id`, `com.shopee.id`) sebelum membaca isi teks notifikasi.
  - Memprioritaskan `EXTRA_BIG_TEXT` di atas `EXTRA_TEXT` agar teks panjang dan nomor referensi tidak terpotong.
  - Mengabaikan notifikasi ber-flag `FLAG_GROUP_SUMMARY` dan notifikasi non-transaksional (promo/iklan ShopeePay/BCA).
  - Menyediakan *local offline queue* di Android (WorkManager) agar notifikasi tetap terkirim ketika perangkat kembali *online*.
- **FR-09 (Email Notification Auto-Parser):** Worker IMAP berkala yang memindai email dari pengirim resmi BCA dan ShopeePay, mengekstrak nominal/waktu/merchant memakai `regex` template per penyedia.
- **FR-10 (Mesin Deduplikasi & Rekonsiliasi Lintas Sumber):**
  - Semua payload mentah disimpan di `raw_ingestion_events` untuk jejak audit dan *re-parsing*.
  - Deduplikasi 2 lapis: (1) nomor referensi unik bank/ShopeePay jika ada, atau (2) `dedup_hash` + *fuzzy matching* berdasarkan `account_id` + `amount` + toleransi waktu (`±24 jam` untuk mencocokkan notifikasi *real-time* vs. tanggal *posting* e-Statement PDF/CSV BCA).
  - Transaksi yang cocok tidak digandakan, melainkan diperkaya metadatanya dan ditandai `reconciled`.

### 5.3 Auto-Kategorisasi & *Rule Engine*
- **FR-11 (Kategori Hierarkis):** Kategori 2 tingkat (Utama → Subkategori) yang dapat dikustomisasi.
- **FR-12 (Rule Engine Deterministik + Fallback AI):** Mencocokkan `category_rules` berbasis prioritas (`keyword`/`regex` pada *merchant* & berita mutasi BCA/ShopeePay) lebih dulu; transaksi tanpa aturan ditandai `needs_review` dengan saran kategori opsional dari LLM dan fitur *"Buat aturan otomatis dari koreksi ini"*.

### 5.4 Dashboard, Anggaran, Aset, Laporan & *Shared Board*
- **FR-13 (Arus Kas & Kalender Harian):** Ringkasan bulanan dengan tanggal tutup buku kustom (mis. sesuai tanggal gajian) dan kalender pengeluaran harian interaktif.
- **FR-14 (Anggaran Bulanan):** Batas anggaran per kategori dan total, indikator progres, sisa aman belanja harian (*safe-to-spend*), dan proyeksi akhir bulan.
- **FR-15 (Aset & Investasi):** *Daily asset snapshot* otomatis, grafik tren 1M/3M/6M/1Y/All, diagram komposisi aset, dan daftar *holdings* investasi.
- **FR-16 (Laporan & Notifikasi Pintar):** Laporan mingguan (*fixed vs. variable*), laporan bulanan, peringatan *budget breach* (80%/100%), transaksi besar, dan pengingat jatuh tempo tagihan Kartu Kredit BCA / SPayLater.
- **FR-17 (*Shared Board*):** Berbagi akun terpilih secara selektif dengan pasangan/keluarga.

---

## 6. Persyaratan Non-Fungsional (*Non-Functional Requirements*)

| Kategori | Persyaratan |
| :--- | :--- |
| **Keamanan Data** | Enkripsi TLS 1.3 saat transmisi; *password* pengguna di-hash dengan `Argon2id`; kredensial IMAP dienkripsi dengan `AES-256-GCM`; kunci biometrik/PIN di Mobile App; *password* PDF e-Statement BCA hanya diproses di RAM. |
| **Privasi Android** | Tidak menggunakan izin terlarang `READ_SMS`; `NotificationListenerService` langsung membuang notifikasi di luar *whitelist* paket BCA/ShopeePay di memori perangkat sebelum teks dibaca atau dikirim. |
| **Performa & Latensi** | `POST /api/ingest/notification` merespons `< 150ms` dengan HTTP `202 Accepted` (*parsing* berjalan *async*). Dashboard bulanan dimuat dalam `< 500ms`. |
| **Integritas Finansial** | Wajib memakai desimal presisi tetap (`NUMERIC(18,2)` di PostgreSQL dan `rust_decimal` di Rust — **dilarang** memakai `f32`/`f64`). Semua mutasi transaksi dan saldo dibungkus transaksi ACID. |
| **Portabilitas & *Backup*** | Mendukung *deployment* Docker Compose (*self-hosted*), *backup* database terjadwal, dan ekspor penuh ke CSV/JSON. |

---

## 7. Arsitektur Teknis & Stack

1. **Rust Backend API & Worker (`axum` + `tokio` + `sqlx` + PostgreSQL)**
   - **REST/JSON API:** Autentikasi JWT (`jsonwebtoken`), CRUD akun/transaksi/anggaran, analitik, dan endpoint *ingestion* (`/api/ingest/notification`, `/api/ingest/statement`, `/api/ingest/receipt`).
   - **Parser Registry (`trait TransactionParser`):** Modul parser terpisah per penyedia — fase awal mengimplementasikan `BcaStatementParser` (CSV & PDF), `BcaNotificationParser`, `BcaEmailParser`, dan `ShopeePayNotificationParser` — lengkap dengan *unit test* berbasis sampel notifikasi/mutasi anonim.
   - **Reconciliation Engine:** Worker asinkron yang menjalankan deduplikasi lintas sumber dan deteksi pasangan transfer `BCA ↔ ShopeePay`.
2. **Web Frontend (Dashboard & Import)**
   - React / Next.js (TypeScript) + Tailwind CSS + ECharts / Recharts untuk analitik, editor `category_rules`, *drag-and-drop* e-Statement BCA + *preview*, dan pengelolaan anggaran.
3. **Mobile Companion App (Android & iOS)**
   - Flutter atau React Native untuk input cepat, ringkasan saldo/pengeluaran, kamera struk OCR, dan kunci biometrik.
   - Modul native Kotlin khusus Android untuk `NotificationListenerService` dengan *whitelist* (`com.bca.mybca.omni.android`, `com.bca`, `com.shopeepay.id`, `com.shopee.id`), filter promo, dan *offline queue* via WorkManager.

### Model Data Inti
- `users`, `shared_boards`, `shared_board_accounts`
- `accounts`, `account_groups`, `asset_snapshots`
- `categories`, `category_rules`, `budgets`
- `transactions`, `transaction_splits`, `raw_ingestion_events`
- `investment_holdings`, `investment_prices`
- `alert_rules`, `notifications_log`

---

## 8. Risiko Utama & Mitigasi

| Risiko | Dampak | Strategi Mitigasi |
| :--- | :--- | :--- |
| **Perubahan format notifikasi / PDF e-Statement BCA & ShopeePay** | Parser gagal mengekstrak transaksi baru. | Simpan payload mentah di `raw_ingestion_events` dengan status `needs_review`; tampilkan notifikasi ke pengguna; sediakan tombol *re-parse* setelah regex diperbarui. |
| **Notifikasi promo Shopee/ShopeePay masuk ke listener** | Polusi data atau *false positive* transaksi. | Terapkan *allowlist* kata kunci transaksi eksplisit (mis. "Pembayaran berhasil", "Isi Saldo", "Transfer berhasil") sebelum *parsing*; buang notifikasi promo di sisi Android maupun server. |
| **Android OS mematikan *background service*** | Notifikasi BCA/ShopeePay terlewat di ROM agresif (Xiaomi/Oppo/Samsung). | Panduan menonaktifkan *battery optimization* saat onboarding, *bound service* standar Android, dan indikator status koneksi *listener* di layar utama app. |
| **Duplikasi transaksi (Notif + Email + e-Statement BCA)** | Saldo dan total pengeluaran membengkak. | Deduplikasi 2 lapis (Referensi unik + *Fuzzy Match* nominal & ±24 jam) serta *Import Preview* sebelum *commit*. |

---

## 9. Roadmap Implementasi & Metrik Keberhasilan

| Fase | Fokus Utama | Kriteria Selesai (*Definition of Done*) |
| :--- | :--- | :--- |
| **Fase 1: Core Ledger, BCA Import & Web MVP** | Auth, CRUD akun (BCA, ShopeePay, Tunai, SPayLater/CC BCA), *ledger* ACID, parser **CSV/PDF e-Statement BCA**, `category_rules`, kalender harian, anggaran dasar, *daily snapshot*, ekspor CSV. | Import e-Statement BCA 1 bulan (`< 500` baris) selesai `< 3 detik`, saldo konsisten, dan *top-up* ke ShopeePay terdeteksi dengan benar. |
| **Fase 2: Mobile App, Android Listener (BCA & ShopeePay) & OCR** | Mobile app (input cepat + kamera struk OCR) + Android `NotificationListenerService` khusus `myBCA`, `BCA mobile`, `ShopeePay`, dan `Shopee` + rekonsiliasi otomatis transfer `BCA ↔ ShopeePay`. | Transaksi QRIS ShopeePay & transfer myBCA muncul di dashboard dalam `< 5 detik` tanpa duplikasi saat e-Statement BCA di-import di akhir bulan. |
| **Fase 3: Email Parser, Investasi & Ekspansi Bank** | Worker IMAP email notifikasi BCA/ShopeePay, modul portofolio investasi (*holdings* + *P&L*), dan penambahan parser bank/*e-wallet* berikutnya (Mandiri, Jago, GoPay, OVO). | Email notifikasi menjadi *fallback* andal jika notifikasi HP terlewat; aset investasi tergabung ke grafik *net worth*. |
| **Fase 4: Smart Alerts, Laporan Berkala & Shared Board** | Laporan mingguan (*fixed vs. variable*) & bulanan, peringatan *budget* & jatuh tempo Kartu Kredit BCA/SPayLater, serta fitur *Shared Board* pasangan. | Minimal 90% transaksi BCA & ShopeePay tercatat otomatis; peringatan anggaran dan tagihan terkirim tepat waktu. |

### Metrik Keberhasilan Produk (*KPIs*)
- **Rasio Otomatisasi (BCA & ShopeePay):** `>= 90%` transaksi non-tunai tercatat otomatis tanpa ketik manual.
- **Akurasi Parsing & Deduplikasi:** Tingkat *false duplicate* `< 1%` pada pengujian gabungan notifikasi Android + e-Statement bulanan BCA.
- **Akurasi Auto-Kategorisasi:** `>= 85%` transaksi terkategorisasi tepat setelah 1 bulan pemakaian aturan (*rules*).
