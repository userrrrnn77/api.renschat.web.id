export interface RagChunk {
  id: string;
  text: string;
}

export interface RagQuery {
  id: string;
  query: string;
  relevant: string[];
}

export const RAG_CHUNKS: RagChunk[] = [
  {
    id: "c01",
    text: "Kebijakan cuti tahunan karyawan: setiap karyawan berhak atas dua belas hari cuti tahunan setelah masa kerja satu tahun.",
  },
  {
    id: "c02",
    text: "Prosedur reimbursement biaya perjalanan dinas: ajukan klaim reimbursement paling lambat tiga puluh hari setelah perjalanan dinas selesai.",
  },
  {
    id: "c03",
    text: "Ketentuan garansi laptop: garansi laptop berlaku dua puluh empat bulan dan tidak mencakup kerusakan akibat cairan.",
  },
  {
    id: "c04",
    text: "Jadwal pemeliharaan server: pemeliharaan server database dilakukan setiap Minggu pukul dua dini hari waktu Jakarta.",
  },
  {
    id: "c05",
    text: "Panduan reset password akun: gunakan tautan lupa password pada halaman login lalu periksa email verifikasi.",
  },
  {
    id: "c06",
    text: "Struktur komisi penjualan: komisi penjualan sebesar lima persen untuk target tercapai dan tujuh persen bila melampaui target.",
  },
  {
    id: "c07",
    text: "Kebijakan kerja jarak jauh: karyawan boleh bekerja remote maksimal tiga hari per minggu dengan persetujuan atasan.",
  },
  {
    id: "c08",
    text: "Annual leave policy: employees accrue annual leave monthly and unused leave expires at the end of March.",
  },
  {
    id: "c09",
    text: "Refund policy for subscriptions: refunds are available within fourteen days of the first payment only.",
  },
  {
    id: "c10",
    text: "Prosedur backup data: backup data harian disimpan terenkripsi di bucket penyimpanan dan dipertahankan selama sembilan puluh hari.",
  },
  {
    id: "c11",
    text: "Aturan keamanan perangkat: perangkat kantor wajib memakai enkripsi disk dan kunci layar otomatis lima menit.",
  },
  {
    id: "c12",
    text: "Daftar kontak darurat: hubungi tim keamanan gedung melalui ekstensi seratus untuk keadaan darurat.",
  },
];

export const RAG_QUERIES: RagQuery[] = [
  { id: "q01", query: "berapa hari cuti tahunan karyawan", relevant: ["c01"] },
  {
    id: "q02",
    query: "how many days of annual leave do employees get",
    relevant: ["c08"],
  },
  {
    id: "q03",
    query: "klaim reimbursement perjalanan dinas",
    relevant: ["c02"],
  },
  { id: "q04", query: "garansi laptop berapa bulan", relevant: ["c03"] },
  {
    id: "q05",
    query: "kapan server database dipelihara",
    relevant: ["c04"],
  },
  { id: "q06", query: "lupa password harus bagaimana", relevant: ["c05"] },
  {
    id: "q07",
    query: "komisi penjualan jika melampaui target",
    relevant: ["c06"],
  },
  {
    id: "q08",
    query: "boleh kerja remote berapa hari seminggu",
    relevant: ["c07"],
  },
  { id: "q09", query: "refund policy subscription", relevant: ["c09"] },
  {
    id: "q10",
    query: "berapa lama backup data disimpan",
    relevant: ["c10"],
  },
  { id: "q11", query: "enkripsi disk perangkat kantor", relevant: ["c11"] },
  { id: "q12", query: "nomor kontak darurat gedung", relevant: ["c12"] },
  {
    id: "q13",
    query: "kebijakan cuti dan annual leave",
    relevant: ["c01", "c08"],
  },
];

export const RAG_BASELINE = {
  recallAt3Min: 0.9,
  recallAt1Min: 0.85,
};

export interface ComplexityCase {
  id: string;
  text: string;
  expect: "simple" | "medium" | "complex";
}

export const COMPLEXITY_CASES: ComplexityCase[] = [
  { id: "empty", text: "", expect: "simple" },
  { id: "greet-hai", text: "hai", expect: "simple" },
  { id: "greet-halo-bre", text: "halo bre", expect: "simple" },
  { id: "ack-oke", text: "oke", expect: "simple" },
  { id: "greet-pagi", text: "selamat pagi", expect: "simple" },
  { id: "thanks-long", text: "terima kasih banyak", expect: "simple" },
  { id: "calc", text: "berapa 2+2", expect: "simple" },
  { id: "doc-pdf-summary", text: "ringkas pdf tadi", expect: "complex" },
  { id: "doc-file-ask", text: "apa isi file ini?", expect: "medium" },
  { id: "doc-lampiran-cek", text: "cek lampiran", expect: "complex" },
  {
    id: "chat-summary",
    text: "rangkum percakapan kita",
    expect: "complex",
  },
  {
    id: "question-general",
    text: "siapa presiden pertama indonesia?",
    expect: "medium",
  },
  {
    id: "en-spreadsheet",
    text: "what is in the spreadsheet?",
    expect: "medium",
  },
  { id: "en-analyze", text: "analyze the attachment", expect: "complex" },
  {
    id: "compare-excel",
    text: "bandingkan kedua file excel",
    expect: "complex",
  },
  {
    id: "question-chat",
    text: "gimana kabar kamu hari ini?",
    expect: "medium",
  },
  { id: "len-299", text: "x".repeat(299), expect: "simple" },
  { id: "len-300", text: "x".repeat(300), expect: "complex" },
];
