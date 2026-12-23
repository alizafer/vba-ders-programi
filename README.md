# VBA ders programı aracı

Giresun Üniversitesi Veri Bilimi ve Analitiği Bölümü lisans haftalık ders programını hazırlayan tek sayfalık araç. Sunucu gerektirmez; tarayıcıda çalışır.

## Dosyalar

| Dosya | Ne işe yarar |
|---|---|
| `index.html` | Aracın kendisi. 2026-2027 Bahar verisi (dersler, öğretim elemanları, derslikler, taslak program) içine gömülüdür. |
| `engine.js` | Program üreten algoritma. Arka planda (Web Worker) çalışır. `index.html` ile aynı klasörde durmalıdır. |
| `.nojekyll` | GitHub Pages'in dosyaları olduğu gibi yayımlamasını sağlar. |

## GitHub Pages ile yayımlama

1. GitHub'da yeni bir depo açın ve bu üç dosyayı deponun köküne yükleyin.
2. **Settings → Pages** bölümünde "Deploy from a branch" seçin; dal olarak `main`, klasör olarak `/ (root)` seçip kaydedin.
3. Birkaç dakika içinde adres `https://<kullanıcı-adı>.github.io/<depo-adı>/` olur.

GitHub Free hesapta Pages yalnızca **herkese açık** depolarla çalışır ve sayfa herkese açık olur. Sayfaya gömülü veri ders adları, öğretim elemanı adları ve taslak programdır; uygunluk bilgileri sayfaya değil, her kullanıcının kendi tarayıcısına kaydedilir.

Yerelde denemek için klasörde `python3 -m http.server` çalıştırıp `http://localhost:8000` adresini açın. Dosyaya çift tıklayarak açmak (`file://`) arka plan hesaplamasını engelleyebilir. Bu durumda araç hesaplamayı sayfada yapar ve sayfa birkaç saniye donabilir.

## claude.ai sürümünden farkları

- **Kayıt:** Değişiklikler yalnızca o tarayıcıda (localStorage) saklanır; ortak kayıt yoktur. Meslektaşlarla paylaşmak için Derslik ve kurallar → "Proje dosyasını indir (.json)" ile dosyayı gönderin, karşı taraf "Proje dosyası yükle" ile açsın.
- **Excel:** İndirmeler tarayıcının kendi indirme özelliğiyle yapılır. Excel kitaplığı cdnjs.cloudflare.com adresinden yüklenir, bu yüzden internet bağlantısı gerekir.

## Veriyi güncelleme

Yeni dönemde araçtaki sekmelerden düzenleyip proje dosyasını indirmeniz yeterli. Gömülü başlangıç verisini değiştirmek için `ders-programi-abc` becerisindeki `scripts/build_tool.py proje.json cikti/` komutu yeni `index.html` dosyasını üretir.

Doldurulmuş uygunluk formlarını ya da kişisel tercihleri içeren proje dosyalarını herkese açık bir depoya yüklemeyin.
