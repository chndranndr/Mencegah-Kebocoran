# Rencana eksekusi Fase 2 — Mobile, Android listener dan OCR

**Status** · Usulan 26 Desember 2026. Belum ada implementasi mobile. Acuan awal adalah [PR #2](https://github.com/chndranndr/Mencegah-Kebocoran/pull/2) yang masuk ke main pada 26 Desember 2026, commit `27c9b04`.

**Hasil yang harus terlihat** · QRIS ShopeePay dan transfer myBCA tampil otomatis di dashboard online dalam **<5 detik**. Impor mutasi BCA akhir bulan mempertahankan saldo tanpa pembukuan ganda. Di Android dan iOS, pengguna dapat membuka aplikasi dengan aman, melihat saldo dan anggaran, memasukkan transaksi, serta mengoreksi foto struk sebelum menyimpan.

[PRD v1.2](../../product-specs/prd.md) · [ADR-002](../../design-docs/adr-002-mobile-stack.md) · [Kriteria AC-01 sampai AC-16](../../product-specs/phase-2-acceptance.md) · [Keamanan](../../SECURITY.md) · [SLO](../../RELIABILITY.md)

## Posisi awal dan pekerjaan yang tersisa

| Komponen | Bukti dari Fase 1 | Perubahan yang diperlukan |
| --- | --- | --- |
| Mobile | [README](../../../apps/mobile/README.md) dan [kontrak Kotlin](../../../apps/mobile/android-listener/README.md) | Buat proyek setelah TD-003 diputuskan. Validasi pada Android fisik dan iOS. |
| Intake | [Handler Axum](../../../backend/crates/api/src/ingest.rs) memeriksa paket, menyimpan event dengan `account_id: None` lalu mengirim 202. [Storage](../../../backend/crates/storage/src/repos/ingestion.rs) memakai kombinasi pengguna, provider dan hash payload. | Tambahkan pemetaan akun milik pengguna, kredensial terbatas dan pengiriman ulang yang stabil. |
| Pemrosesan | [Worker](../../../backend/crates/worker/src/main.rs) memeriksa hingga 100 event per siklus dua detik. [Parser ShopeePay](../../../backend/crates/parsers/src/lib.rs) baru menyaring promo. Event lain masuk tinjauan. | Parsing kedua provider, klaim aman antarworker, transaksi ledger, pengayaan hasil impor dan reparse yang sama perilakunya. |
| Dashboard | [Halaman web](../../../apps/web/src/app/page.tsx) memuat ulang saat dependensi berubah atau pengguna menekan refresh. | Tambahkan pembaruan otomatis dan transaksi terbaru yang bisa diidentifikasi. Ukur sampai perubahan tampil. |
| Struk | [Kontrak HTTP Fase 1](../../generated/api-contract.md) mengenal sumber `receipt_ocr`. Route unggah belum terdaftar. | Tambahkan kontrak draf, retensi, penanganan kegagalan OCR dan konfirmasi idempoten. |

Tahap ini tidak mencakup IMAP, bank baru, investasi, alert, shared board atau listener iOS. Verifikasi isolasi kurs per pengguna dan pemulihan backup dari pekerjaan Fase 1.5 sebelum uji multi-pengguna dengan data nyata. Pengembangan menggunakan data sintetis dapat berjalan terpisah.

## Urutan pengiriman

Setiap baris dapat dipecah menjadi PR kecil. Untuk tiap bagian, tulis dan tinjau tes yang gagal terlebih dahulu dengan mengikuti [alur acceptance](../../../tests/acceptance/README.md). Pertahankan proteksi suite dan tes Fase 1. Nomor AC merujuk ke spesifikasi terpisah.

| Tahap dan pemilik teknis | Prasyarat | Hasil dan syarat lanjut |
| --- | --- | --- |
| M0 · Arsitektur, produk dan API | Fase 1 | Tinjau ADR-002. Setelah disetujui, ubah status ke Accepted dan tutup TD-003. Sepakati kontrak di bawah, batas retensi dan contoh sintetis. Bekukan kasus AC-01–16 sebelum implementasi terkait. |
| M1 · Mobile dan CI | M0 | Buat RN/TS dengan proyek native, Kotlin dan build rilis uji di kedua OS. Buktikan Codegen, kamera, kunci, penyimpanan sesi, presisi dan alur input cepat sampai ringkasan. AC-01–03. |
| M2 · Rust API, storage dan worker | M0 | Buat migrasi tambahan, otorisasi perangkat, pemetaan akun, parser BCA dan ShopeePay, serta pemrosesan ulang. Pakai ledger yang ada untuk dedup dan rekonsiliasi. Buktikan hasil dengan HTTP dan PostgreSQL sebelum memasang listener. AC-06–12. |
| M3 · Android dan web | M1, M2 | Sambungkan service, antrean, pengiriman, status, tinjauan dan dashboard. Uji satu QRIS dan satu transfer myBCA pada perangkat sejak awal. Lanjutkan ke offline, promo, akses dicabut, reboot dan impor ulang. AC-04–12, AC-15. |
| M4 · OCR dan mobile | M1 dan kontrak M0 | Buat adaptor OCR privat, unggah dan draf, edit, batal, konfirmasi serta pembersihan. Uji pembukuan bersama M2. AC-13–14. |
| M5 · QA dan operasi | M2–M4 | Jalankan matriks perangkat, regresi Fase 1, pengukuran latensi, simulasi kegagalan dan pemulihan. Terbitkan hasil AC-01–16 per commit. |

M1 dan M2 dapat berjalan bersamaan. M4 dapat dimulai saat M3 berlangsung. Prioritas integrasi pertama adalah membuktikan jalur notifikasi hingga dashboard karena risikonya paling besar.

## Kontrak integrasi

### Notifikasi dan akun

- Pertahankan `POST /api/ingest/notification` dengan `package_name`, `title`, `text`, `received_at` UTC dan `is_group_summary` opsional, default false. Pemetaan `big_text` fixture ke `text` terjadi sekali. Kirim ulang body dan waktu yang sama. Server menyimpan payload di `raw_ingestion_events` sebelum parsing dan menjawab `202 {event_id, status: "pending"}`. Respons menyatakan penerimaan. Periksa status pemrosesan untuk mengetahui hasil pembukuan.
- Tambahan yang diusulkan untuk M0 adalah registrasi dan pencabutan kredensial unggah perangkat melalui sesi interaktif, tanpa memperluas hak worker. Pertahankan JWT lama untuk kompatibilitas API. Batasi kredensial unggah ke endpoint notifikasi dan tolak akses lintas pengguna. Setelah `401`, hentikan pengiriman sampai pemilik yang sama melakukan autentikasi ulang. Saat logout, hentikan capture, batalkan job dan hapus kredensial. Tampilkan jumlah yang tertunda dan minta pilihan sinkronisasi atau hapus sebelum logout agar data tidak berpindah pengguna.
- Ikat pemetaan di server pada pengguna, provider, jenis sumber dana dan pengenal rekening tersamarkan bila tersedia. Gunakan pilihan eksplisit pengguna bila hanya satu pemetaan sesuai. Jika dua rekening BCA masih mungkin, jangan menebak dari paket atau memilih rekening pertama. Sediakan pemilihan akun saat review, validasi pemilik, lalu lakukan reparse. Simpan jejak akun yang dipilih untuk replay.
- Worker memvalidasi ulang paket, grup dan promo. Gunakan [referensi BCA](../../references/bca-formats.md) dan [ShopeePay](../../references/shopeepay-formats.md). Terapkan `TransactionParser`, dedup, rekonsiliasi transfer dan aturan kategori berurutan. Pisahkan kegagalan parsing dari transaksi valid yang belum punya kategori. Proses event baru dan `POST /api/ingestion-events/:id/reparse` dengan aturan identik. Gunakan `GET /api/ingestion-events` untuk tinjauan setelah unlock.
- Klaim event secara eksklusif dengan pemulihan setelah crash. Dalam satu transaksi SQL, cek ulang event dan kandidat, kunci akun secara deterministik, tulis atau perkaya transaksi, terapkan saldo dan perbarui status. Cegah event atau pasangan terpakai dua kali ketika impor, reparse dan worker berlomba. Pertahankan DAG [ADR-001](../../design-docs/adr-001-layered-architecture.md).

### Aplikasi dan OCR

- Gunakan `POST /api/auth/login`, `GET /api/accounts`, `POST /api/transactions`, `GET /api/dashboard/summary` dan `GET /api/budgets`. Pertahankan periode, zona waktu dan nominal desimal. Bandingkan hasil dengan web.
- **Usulan baru.** `POST /api/ingest/receipt` menerima satu JPEG/PNG multipart terautentikasi. Usulan batas 5 MiB, validasi ukuran, dimensi, isi dan MIME. Kembalikan `202` dengan ID draf. `GET /api/ingest/receipt/:id` memberi status dan hasil `{merchant, occurred_at, total_amount, line_items[]}`. Izinkan koreksi manual. `POST /api/ingest/receipt/:id/confirm` menerima akun, kategori dan nilai final. Kaitkan satu draf ke maksimal satu transaksi `receipt_ocr`. Pengulangan identik mengembalikan transaksi semula, perubahan setelah konfirmasi ditolak. `DELETE /api/ingest/receipt/:id` membatalkan draf yang belum dikonfirmasi.
- Simpan objek gambar privat terenkripsi sebelum OCR. Arsipkan rujukan tertutup dan hash di event, lalu hasil mentah OCR sebelum normalisasi. Jangan tampilkan foto, lokasi objek atau URL bertanda tangan di daftar event umum. Usulan retensi foto maksimum 24 jam, hapus lebih awal setelah batal atau konfirmasi. Sesudah penghapusan, reparse memakai hasil OCR yang tersimpan. Jika ekstraksi belum berhasil, minta unggah ulang. Hapus cache kamera lokal setelah unggah atau batal, bersihkan sisa saat startup. Sepakati retensi arsip bersama pemilik produk di M0. Jangan meneruskan struk ke penyedia eksternal secara default.
- Dokumentasikan tambahan di kontrak Fase 2, perbarui [skema](../../generated/db-schema.md) bersama migrasi, uji kompatibilitas 42 endpoint lama. Nama route tambahan dan limit di atas masih usulan.

## Pengukuran dan rilis

- Setelah commit, bangunkan worker melalui sinyal PostgreSQL dengan polling pemulihan. Pisahkan snapshot harian dari jalur kritis. Refresh daftar transaksi terbaru serta ringkasan dashboard aktif setiap satu detik selama uji awal. Hentikan polling saat tab tersembunyi. Ukur beban dan cegah respons lama menimpa yang baru.
- Anggaran awal untuk diagnosis adalah 1.000 ms capture dan pengiriman sampai server, 150 ms intake, 1.500 ms antrean hingga commit, serta 1.500 ms hingga tampilan. Sisa 850 ms untuk variasi. Uji batas total secara langsung sesuai AC-15. Penjumlahan persentil tidak membuktikan SLO.
- Pantau umur event tertua, jumlah tertunda, retry, `needs_review`, `ignored_promo`, waktu commit dan render tanpa teks, JWT, foto atau nominal. Mulai dengan pengguna uji yang ikut serta. Aktifkan listener, posting otomatis dan OCR secara terpisah setelah AC terkait lulus.
- Jika ada kebocoran, selisih saldo, duplikasi atau regresi waktu, hentikan perluasan. Matikan fitur terdampak, hentikan posting otomatis, pertahankan event sah untuk tinjauan, cabut kredensial jika perlu. Kembalikan aplikasi dan worker ke build kompatibel, pertahankan skema aditif. Rekonsiliasi saldo sebelum replay idempoten. Input manual dan impor tetap tersedia.
- Selesai setelah seluruh kasus lulus dengan bukti yang disanitasi, [matriks kualitas](../../QUALITY_SCORE.md) diperbarui dan verifikasi [CI](../../../.github/workflows/ci.yml) hijau. Pindahkan rencana ke completed setelah rilis dan perbaiki tautan.
