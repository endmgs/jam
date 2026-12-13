# 🎧 Jam — birlikte, tam senkron müzik dinleme

Spotify Jam benzeri ortak dinleme odası. Farkı: herkes **aynı milisaniyede** duyar
ve senkron zamanla bozulmaz.

## Çalıştırma

```
baslat.bat
```

veya elle:

```
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
.venv\Scripts\python server.py          # port: 3000 (server.py 8080 ile değiştir)
```

Sunucu açılınca iki adres yazar:
- `http://localhost:3000` — bu bilgisayardan
- `http://192.168.x.x:3000` — aynı Wi-Fi'daki telefon/bilgisayarlardan

İnternet üzerinden arkadaşlarla kullanmak için sunucuyu bir tünelle dışarı açın
(ör. `cloudflared tunnel --url http://localhost:3000`) ve verilen https adresini paylaşın.

## Neden senkron bozulmuyor?

Spotify Jam'de her cihaz şarkıyı kendisi akışla çeker ve "yaklaşık" aynı yerden başlar;
ağ gecikmesi ve arabellek farkları birikir. Burada:

1. **Ortak saat** — Her istemci sunucuyla sürekli ping/pong yapar, en düşük gecikmeli
   örneklerden saat farkını ±1 ms civarında hesaplar (NTP mantığı).
2. **Mutlak zamanlama** — Sunucu "şu şarkı, sunucu saatiyle T anında, X. saniyeden
   başlar" der. Komut biraz ileri bir zamana verilir, herkes zamanında alır.
3. **Örnek hassasiyetinde çalma** — Şarkı önce tamamen indirilir ve çözülür;
   Web Audio ile hoparlör çıkış gecikmesi de hesaba katılarak tam o ana zamanlanır.
   Ağ, çalma sırasında artık devrede değildir → takılma yok.
4. **Sürekli düzeltme** — Saniyede 5 kez sapma ölçülür. Küçük sapma (4–40 ms)
   duyulmayacak kadar küçük hız ayarıyla (±%0.5) eritilir; büyük sapma anında düzeltilir.
5. **Herkesi bekle** — Yeni şarkı, herkes hazır olunca (en fazla 10 sn) başlar.
   Geç kalan, doğru konumdan sessizce katılır.

Testte iki istemci arası ölçülen fark: **0.5–4 ms**.

## P2P mimarisi

- Ses dosyaları **sunucuda saklanmaz**; cihazlar arasında WebRTC veri kanalıyla gider.
- Sürü mantığı: şarkıyı indiren herkes onu başkalarına da sunar. Ekleyen kişi çıksa bile
  şarkı odada yaşamaya devam eder.
- P2P kurulamazsa (sıkı NAT, kurumsal ağ) aynı veri otomatik olarak sunucu üzerinden
  aktarılır; P2P sonradan açılırsa indirme kaldığı yerden doğrudan yola geçer.
- Sunucu yalnızca: oda durumu, saat, sinyalleşme ve gerektiğinde yedek aktarım.

Neden tamamen sunucusuz değil? Tarayıcıların birbirini bulması için yine bir sinyal
noktası gerekir, oda sahibini "otorite" yapmak ise o kişi çıkınca odayı öldürür.
Hafif bir koordinatör + P2P veri, hem dayanıklı hem ucuz olan dengedir.

## Özellikler

- Oda kodu / davet bağlantısı, yeniden bağlanmada otomatik geri dönüş
- Kuyruk: sürükle-bırak ekleme ve sıralama, oylama (▲), oyla sıralama modu
- Oyla atlama (çoğunluk), karıştır, tekrar (tümü / tek)
- İzinler: misafir kontrolü, ekleme, düzenleme; sahiplik devri, odadan çıkarma
- Sohbet ve uçan emoji tepkileri
- Kişi listesinde herkesin canlı senkron sapması, ping'i ve P2P/sunucu bağlantı türü
- Bluetooth gecikme telafisi (kişiye özel, −400…+400 ms)
- MP3 etiketleri (başlık, sanatçı, albüm, kapak), kapaktan otomatik tema rengi
- Görselleştirici, kilit ekranı / medya tuşları, klavye kısayolları
- Telefon uyumlu arayüz

## Spotify modu

Kuyruğa yerel dosyaların yanında Spotify şarkıları da eklenebilir (ikisi karışık olabilir).
Spotify sesi şifreli olduğu için dosya paylaşılmaz: herkes **kendi Premium hesabıyla** dinler,
Jam sadece "şu şarkıyı şu anda şu saniyeden çal" komutunu ortak saate göre zamanlar.

**Oda sahibi, bir kez:**
1. https://developer.spotify.com/dashboard → *Create app* (hesapta Premium olmalı)
2. Redirect URI: `http://127.0.0.1:3000/spotify/callback` (port farklı olsa da bu yeterli)
3. API olarak *Web API* ve *Web Playback SDK*'yı seç
4. *User Management*'a dinleyecek herkesin Spotify e-postasını ekle (**Spotify kuralı: en fazla 5 kişi**)
5. Jam → Ayarlar → Spotify → *Client ID*'yi yapıştır

**Her dinleyici:** Ayarlar → *Spotify'a bağlan*, sonra çalma yolunu seç:

| Yol | Nerede | Senkron (tahmini, simülasyonla) |
|---|---|---|
| Bu tarayıcıda çal | Bilgisayar tarayıcısı (127.0.0.1 veya https) | ~5–40 ms |
| Kendi Spotify uygulamamda çal | Telefon, bilgisayar uygulaması, hoparlör | ~50–150 ms |

Nasıl senkron kalıyor: tarayıcı modunda şarkı sessizce önceden yüklenip doğru konumda bekletilir,
başlangıçta sadece "devam" komutu gider. Konum sürekli ölçülür, eşik aşılınca sarılarak düzeltilir.
Her cihazın komut gecikmesi ölçülüp öğrenilir; sonraki komutlar o kadar erken verilir.
Parça sonunda Spotify'ın kendi "otomatik çal"ına geçmesi engellenir.

Yerel ağdaki `http://192.168.x.x` adresinden girenlerde Spotify girişi iki adımlıdır
(Spotify, http yönlendirmeyi yalnızca 127.0.0.1'e izin veriyor): açılan "siteye ulaşılamıyor"
sayfasının adresi kopyalanıp Jam'e yapıştırılır. Bu cihazlarda tarayıcıda çalma yerine
"Spotify uygulamamda çal" kullanılır.

## Test parametreleri

- `?nop2p` — P2P'yi kapatır (yedek yolu test etmek için)
- `?nostun` — STUN sunucularını kullanmaz (yalnız yerel ağ)

## Dosyalar

| Dosya | Görev |
|---|---|
| `server.py` | Oda durumu, saat, sinyalleşme, yedek aktarım |
| `public/js/net.js` | WebSocket + saat senkronu |
| `public/js/player.js` | Senkron ses motoru ve sapma düzeltici |
| `public/js/peers.js` | WebRTC P2P ağı (+ sunucu yedeği) |
| `public/js/transfer.js` | Sürü tabanlı dosya dağıtımı |
| `public/js/meta.js` | ID3 etiketleri, kapak, tema rengi |
| `public/js/spotify.js` | Spotify girişi (PKCE) ve Web API |
| `public/js/spotify-player.js` | Spotify senkron çalar ve gecikme öğrenme |
| `public/js/app.js` | Arayüz |
