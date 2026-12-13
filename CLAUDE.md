# Jam — Claude için proje rehberi

Arkadaşlarla milisaniye hassasiyetinde senkron müzik dinleme uygulaması. Bu depoda
iki geliştirici, her biri kendi Claude'uyla çalışıyor. Bu dosya ikisinin de aynı
kurallar ve bilgiyle çalışması için var: bir karar değişirse **burayı da güncelle**.

## Dil ve iletişim
- Kullanıcılar Türkçe yazıyor; yanıtlar, arayüz metinleri, kod yorumları ve commit mesajları **Türkçe**.
- Kod içindeki tanımlayıcılar (değişken, fonksiyon adları) İngilizce kalır.

## Teknoloji (kasıtlı seçimler — değiştirmeden önce sor)
- **Sunucu:** Python 3.12 + `aiohttp`, tek dosya: `server.py`. Node.js kullanılmıyor (geliştirici makinelerinde kurulu değil).
- **İstemci:** Saf JavaScript ES modülleri, `public/` altında. **Derleme adımı, framework, npm paketi yok.** Tek dış kaynak, Spotify modunda çalışırken yüklenen Spotify Web Playback SDK.
- **Paketleme:** `paketle.bat` → PyInstaller ile `dist/Jam.exe` (tek dosya) + `dist/Jam-Windows.zip`. `dist/`, `build/` ve `.venv/` depoya girmez; exe'ler GitHub Releases'e yüklenir.

## Çalıştırma ve test
```
baslat.bat                                  # ilk seferde .venv kurar, sonra sunucuyu açar
.venv\Scripts\python server.py 3000         # elle; port doluysa sıradaki boş portu seçer
```
- Tarayıcıda **`http://127.0.0.1:3000`** aç. `localhost` 127.0.0.1'e yönlendirilir, çünkü Spotify `localhost`'u kabul etmiyor.
- Otomatik test paketi yok; doğrulama elle ve tarayıcıda yapılır:
  - **Çok kullanıcı:** Aynı tarayıcıda birden fazla sekme aç. Kimlik `sessionStorage`'da tutulduğu için her sekme ayrı kullanıcı sayılır.
  - **Test parametreleri:** `?nop2p` P2P'yi kapatıp sunucu yedek yolunu test eder; `?nostun` STUN sunucusu kullanmaz.
  - **Hata ayıklama:** Konsolda `window.jam` nesnesi var (`net`, `peers`, `lib`, `player`, `spotify`, `spApi`, `room`).
  - **Senkron ölçümü:** İki sekmede aynı duvar saati anındaki (`Date.now()` → `performance.timeOrigin` ile perf zamanına çevir) çalma konumunu karşılaştır. Kendi raporladığı `drift` öz-ölçümdür, tek başına kanıt değildir. Hedef: yerel modda < 5 ms.
  - **Test sesi:** JS ile WAV üretip `DataTransfer` + `drop` olayıyla eklenebilir; ses dosyası gerekmez.
- Python değişikliğinden sonra en azından `python -m py_compile server.py` çalıştır.
- Değişiklik bitince sunucuyu yeniden başlatıp tarayıcıda gerçekten dene; konsolda hata kalmasın.

## Mimari

```
server.py            oda durumu (tek doğru kaynak), ortak saat, WebRTC sinyalleşmesi, yedek aktarım
public/js/net.js     WebSocket + saat senkronu (ping/pong, en düşük RTT örneklerinin medyanı)
public/js/player.js  yerel dosyalar için Web Audio senkron motoru + sapma düzeltici
public/js/peers.js   WebRTC veri kanalı ağı (mesh) + sunucu üzerinden yedek yol
public/js/transfer.js  sürü (swarm) mantığıyla dosya dağıtımı
public/js/spotify.js   Spotify girişi (PKCE) + Web API
public/js/spotify-player.js  Spotify için senkron çalar (tarayıcı SDK'sı / Spotify Connect)
public/js/meta.js    ID3 etiketleri, kapak küçültme, tema rengi
public/js/app.js     arayüz; iki motoru parça türüne göre seçer
```

### Senkronun temeli (bozma!)
- Sunucu monotonik saat tutar (`now_ms()`). İstemciler `net.offset` ile bu saate kilitlenir: `net.serverNow()`.
- Çalma durumu: `playback = {trackId, playing, pos, anchor, buffering, seq}`.
  - Konum formülü: `pos + (serverNow - anchor) / 1000`. `anchor` sunucu zamanıdır (ms).
  - Başlatmalar biraz ileri bir zamana verilir (`lead_ms()`, Spotify parçalarında + `SPOTIFY_EXTRA_LEAD`).
  - Her değişiklikte `seq` artar.
- **"Herkesi bekle":** Yeni parça önce `buffering: true` olur. Her istemci `ready` gönderince (ya da `WAIT_ALL_TIMEOUT` dolunca) `anchor` belirlenir.
  - Çalamayan istemci (ör. Spotify'a bağlı olmayan) `ready`'yi hemen göndermeli; aksi hâlde herkesi bekletir.
- **Yerel mod:** Dosya tamamen indirilir ve çözülür. `getOutputTimestamp()` ile hoparlör çıkış anına göre zamanlanır.
  - Küçük sapma (> `DEADBAND`): `playbackRate` ±%0.5 ile eritilir.
  - Büyük sapma (> `HARD_RESYNC` = 40 ms): kısa geçişle yeniden hizalanır.
- Parça sonu sunucuda zamanlanır (`schedule` → `advance`); istemciler kendi başına sonraki parçaya geçmez.

### P2P ve dosya dağıtımı
- **Ses dosyaları sunucuda saklanmaz.** Bu bilinçli bir karar (gizlilik + sunucu yükü). Sunucu sadece aktarıcıdır.
- Mesh bağlantıda teklifi daima **id'si küçük olan** eş başlatır.
- Çerçeve biçimi: `[u16 başlık uzunluğu][JSON başlık][ikili yük]`. Aynı çerçeve hem veri kanalından hem sunucu aktarımından geçer; sunucu aktarımında başlıkta `to` olur, sunucu bunu `from` yapar.
- Bir aktarım baştan sona **tek yol** kullanır: P2P'de 16 KB, sunucu aktarımında 64 KB parçalar. Yolları karıştırmak sırayı bozar.
  - Sunucu yolundan başlayan indirme, P2P açılınca kaldığı yerden P2P'ye geçer.
- Tamamen indiren her istemci `have` gönderir ve sunucu (holder) olur.
  - İndirme takılırsa (`STALL_MS`) veya kaynak düşerse, kalınan konumdan başka bir kaynağa geçilir.

### Spotify modu
- Spotify parçaları `kind: "spotify"`, `uri: "spotify:track:…"` taşır. Dosya indirilmez; herkes kendi Premium hesabıyla çalar.
- İki çalma yolu:
  - **browser:** Web Playback SDK. Güvenli bağlam (127.0.0.1 veya https) ve masaüstü tarayıcı gerekir.
    - Parça sessizce ön yüklenip duraklatılır; başlangıçta sadece `resume` gönderilir.
    - Yüklüyken sarma hızlı yerel `seek` ile yapılır.
  - **device:** Spotify Connect (Web API). Kullanıcının kendi uygulaması çalar; daha kaba senkron.
- Komut gecikmeleri ölçülüp öğrenilir (`localStorage['jam.sp.lat']`). Düzeltme sarma ile yapılır; eşik ve bekleme süreleri `MODES` içinde.
- Parça sonuna 0.35 sn kala duraklatılır, böylece Spotify'ın kendi otomatik çalması devreye girmez.
- **Spotify kısıtları (Şubat 2026 sonrası, geliştirici modu):**
  - Uygulama sahibinde Premium olmalı; en fazla **5 yetkili kullanıcı**.
  - `GET /search` en fazla `limit=10`.
  - Kullanıcı nesnesinde artık `product`/`email`/`country` yok; Premium kontrolü çalma hatasından anlaşılır.
  - Toplu `GET /tracks` ve `GET /playlists/{id}/tracks` kaldırıldı; tek `GET /tracks/{id}` ve `/playlists/{id}/items` var.
  - Yeni uç nokta kullanmadan önce güncel Spotify değişiklik notlarını kontrol et.
- **Yönlendirme adresi:**
  - Spotify panelinde kayıtlı adres `http://127.0.0.1:3000/spotify/callback`. PKCE'de loopback portu serbest, bu yüzden 3001 vb. de çalışır.
  - Yerel ağdan (`http://192.168.x.x`) girenler "adresi yapıştır" akışını kullanır.
  - Orada `crypto.subtle` olmadığı için `spotify.js` içinde yedek SHA-256 var.
- Client ID gizli değildir (PKCE); oda ayarı olarak sunucuda tutulur. **İstemci sırrı (client secret) asla kullanılmaz.**

### Protokol (WebSocket, JSON, `t` alanı)
- **İstemci → sunucu:** `join`, `ping`, `signal`, `status`, `addTrack`, `have`, `ready`, `chat`, `react`, `rename`, `vote`, `skipVote`, `play`, `pause`, `seek`, `next`, `prev`, `playTrack`, `remove`, `move`, `settings`, `makeHost`, `kick`, `clearQueue`.
- **Sunucu → istemci:** `welcome`, `state` (tam oda anlık görüntüsü), `members` (saniyede bir), `pong`, `signal`, `cover`, `holders`, `chat`, `react`, `toast`, `peerJoined`, `peerLeft`, `kicked`, `error`.
- İkili WebSocket mesajları sadece eşler arası yedek aktarım içindir.
- **Yeni mesaj eklerken:** sunucuda girdiyi doğrula (`clean_text`, tür ve aralık kontrolü), izni kontrol et (`can()`), bu listeyi güncelle.

## Kod kuralları
- **Güvenlik:**
  - Kullanıcıdan gelen hiçbir metni `innerHTML` ile basma. `app.js`'deki `h()` yardımcısını ve `textContent` kullan.
  - Sunucu her girdiyi doğrular; istemciye güvenilmez.
- **Gizlilik:** Kişisel bilgi (gerçek ad, e-posta, IP, `C:\Users\...` yolları) koda, commit'e veya test verisine girmesin.
- **Dosya yapısı:** Yeni bir istemci özelliği uygunsa kendi modülüne girer. `app.js` zaten büyük; mantığı oraya yığma.
- **Bilinen tuzaklar:**
  - `decodeAudioData` ArrayBuffer'ı devralır → kopyasını ver (`bytes.slice(0)`).
  - SVG öğelerinde `.hidden` çalışmaz → `toggleAttribute('hidden', …)`.
  - Windows konsolu: `server.py` stdout'u UTF-8'e çeviriyor, kaldırma.
  - `.bat` dosyaları CRLF olmalı (`.gitattributes` hallediyor).
  - Paketlenmiş exe'de dosya yolu `sys._MEIPASS` üzerinden bulunur (`ROOT` değişkeni).

## Git ve iş birliği
- **`main`'e doğrudan gönderme.** Her iş için kısa, anlamlı adlı bir dal aç (ör. `ozellik/sarki-listesi`, `duzeltme/senkron-kaymasi`) ve Pull Request ile birleştir.
- **İşe başlamadan:** `git pull` ile `main`'i güncelle, dalını ondan aç. Uzun süren dallarda ara ara `main`'i içeri al.
- **Çakışma azaltma:** Aynı anda aynı dosyada büyük değişiklik yapmamaya çalışın. İş bölümünü GitHub Issues'ta yazın.
- **PR açıklaması:** Ne değişti, neden, nasıl test edildi.
- **Commit:** Mesajlar Türkçe; ilk satır kısa özet. Her geliştirici kendi `git config user.email`'ini (tercihen GitHub noreply adresi) kullanır.
- **Sürüm:** `paketle.bat` → `gh release create vX.Y.Z dist\Jam-Windows.zip`. Önce `main` güncel ve test edilmiş olmalı.
