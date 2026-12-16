# Auditoria ao pipeline de imagem — relatório técnico

Data: 16 de dezembro de 2026 · Base: commit `dc05fff` · Motor: Sharp 0.34.5 (libvips 8.17.3, mozjpeg, libwebp 1.6.0, libaom 3.13.1)

## 1. Causa real do problema

O blur está **no ficheiro exportado**, não só na pré-visualização. Reproduzi-o com as definições que a própria app tinha guardadas (quase sempre WebP ou AVIF a ~70%, sem resize nem limite de tamanho). Três causas, por ordem de peso:

1. **O slider entregava o seu número diretamente a cada encoder**, e o mesmo número vale coisas muito diferentes em cada um. Em imagens exigentes, "WebP 70" correspondia ao que o JPEG dá a cerca de 40; "AVIF 70" a cerca de 81. A 70% em WebP sobrevivia 34% da textura fina de pele, 25% de malha escura e 26% de bordado branco (medido num alvo de texturas de baixo contraste).
2. **Não havia qualidade alta utilizável em WebP.** A partir de 85% o código ligava `nearLossless`, que na prática é compressão sem perdas: o ficheiro saltava de 169 KB (80%) para 2 951 KB (85–90%). Para ter ficheiros leves era obrigatório ficar abaixo de 85, exatamente onde a textura se perde.
3. **Croma 4:2:0 abaixo de 85% em AVIF e JPEG.** Numa imagem com tecidos saturados, só 16–21% (JPEG) e ~70% (AVIF) do detalhe de cor sobrevivia. Em AVIF, 4:4:4 custa ~0,2 dB de luma a tamanho igual e recupera esse detalhe.

O que **não** era causa: presets e deblocking do WebP, trellis e tabelas de quantização do mozjpeg (todas as variantes ficam a menos de ~0,5 dB umas das outras a tamanho igual), compressões sucessivas (não existem) e o motor (já era Sharp).

Com resize ligado havia dois problemas adicionais, de sinal contrário ao blur:

- **Sharpening fixo a mais**: `sharpen({ sigma: 0.6 })` deixava 136–149% do detalhe de uma referência vetorial ideal (oversharpening), afinando também as zonas lisas.
- **Resize em espaço gama** escurece padrões finos de alto contraste: −58% de luminância em risca fina, −8,5% em ganga.

## 2. Auditoria ponto a ponto

| Ponto | Resultado |
|---|---|
| Motor | Sharp/libvips no processo principal (Electron); jsquash WASM no build web. Mantido: é o motor nativo de referência e nenhum teste justificou trocá-lo. |
| Algoritmo de resize | Lanczos 3 (correto), mas em espaço gama. Agora em luz linear. |
| Conversões intermédias | Nenhuma com perdas. Os crops passam por Canvas → PNG sem perdas (8 bits sRGB). |
| Compressões sucessivas | Não existem. Cada otimização parte do ficheiro original; um segundo crop parte do PNG sem perdas do primeiro. |
| Redimensionamentos múltiplos | Só no crop em lote para um tamanho fixo combinado com "Resize outputs" (Canvas e depois Sharp). Não alterado, ver secção 6. |
| Canvas / Chromium | Não é usado para codificar no Electron. É usado para crop e crop com estilos. |
| Espaço de cor | Sharp converte o perfil embutido para sRGB (correto para web). Encontrei e corrigi um bug meu durante o trabalho: perfil ICC + pipeline linear dava imagem preta. |
| Chroma subsampling | 4:2:0 abaixo de 85% em AVIF/JPEG. AVIF passa a 4:4:4 sempre; JPEG é decidido por medição em modo smart. WebP com perdas é sempre 4:2:0 (limitação do formato). |
| Filtros de suavização | Nenhum blur aplicado. `smartDeblock` do WebP não tem efeito mensurável a tamanho igual. |
| Pré-visualização vs exportado | A pré-visualização já usava o ficheiro codificado real. O "100%" do zoom era "ajustado à janela", não píxeis reais. |
| Lógica do slider | Sem inversões, mas com o salto do WebP aos 85% e sem escala comum entre formatos. |
| Escalas dos codecs | Não havia conversão. Agora há uma escala calibrada (`src/lib/qualityScale.ts`). |

Pré-visualização no Electron: `devicePixelRatio` é 2 neste Mac, não há `image-rendering` no CSS, as miniaturas usam o ficheiro otimizado completo (não uma versão de baixa resolução). Em modo "fit" o Chromium reamostra ambas as imagens, o que suaviza a comparação mas não o ficheiro.

## 3. Alterações realizadas

| Ficheiro | O quê |
|---|---|
| `electron/main/imagePipeline.ts` (novo) | Pipeline completo: decode → orientação EXIF → sRGB → resize em luz linear → sharpening adaptativo → encode → (smart) decode e validação. |
| `electron/main/quality.ts` (novo) | Métrica percetual (MS-SSIM em Y/Cb/Cr, pior caso nas zonas com detalhe), índice de nitidez, detalhe preservado. |
| `src/lib/qualityScale.ts` (novo) | Escala única do slider → número próprio de cada encoder; alvos do modo smart. Usada também no build web. |
| `src/lib/optimizationProfiles.ts` (novo) | Os 8 perfis. |
| `src/types/optimization.ts` (novo) | Tipo de opções único (estava repetido em 4 ficheiros). |
| `electron/main/index.ts`, `preload/index.ts`, `src/types/electron.d.ts` | IPC passa a usar o novo pipeline e valida as opções novas. |
| `OptimizationControls.tsx`, `App.tsx` | Seletor de perfil, "Smart compression", sharpening, filtro de resize, croma JPEG. Sem alterações de design. |
| `ImageComparison.tsx` | Zoom real a 100% e 200% sincronizado, píxeis exatos. |
| `scripts/benchmark-images.ts` (novo) | Benchmark antes/depois e calibração, para correr nas tuas imagens. |
| `electron/main/imagePipeline.test.ts` (novo) | 13 testes do pipeline (37 no total, todos a passar). |

### Resize

Erro de luminância por tecido e halos numa aresta 64|192, redução 3000 → 1200 px:

| Kernel | Espaço | Risca fina | Ganga | Overshoot | Undershoot |
|---|---|---|---|---|---|
| Lanczos 3 | gama (antes) | −57,9% | −8,5% | 4,7% | 3,9% |
| Lanczos 3 | linear (agora) | 0,2% | −0,7% | 3,1% | 9,4% |
| Lanczos 2 | linear | −0,3% | −0,4% | 1,6% | 3,1% |
| Mitchell | linear | 0,2% | −0,6% | 0,8% | 0,0% |
| Bicubic | linear | 0,2% | −0,4% | 1,6% | 3,1% |

Lanczos 3 em luz linear é o padrão. Custo: o lado escuro das arestas fica com mais undershoot; quem preferir menos halos tem Lanczos 2 e Mitchell no seletor. `gamma(2.2)` do Sharp foi rejeitado: posteriza as sombras (5 níveis em 41). Nunca amplia; a orientação EXIF é aplicada antes.

### Sharpening adaptativo

Só atua depois de um resize. A força cresce com o fator de redução e desce quando a imagem redimensionada já está nítida ou tem ruído (índice de nitidez medido na própria imagem). Zonas lisas não são tocadas (`m1: 0`) e os halos estão limitados (`y2: 3`, `y3: 6`).

| 3000 → 1200 px | Detalhe vs referência ideal | Fidelidade (dB) |
|---|---|---|
| Sem sharpening | 76% | 19,9 |
| Antes (`sigma 0.6` fixo) | 145% | 18,0 |
| Agora (`sigma 0.7, m2 1`) | 98% | 19,9 |

Pode ser desligado por completo ("Adaptive sharpening after resize").

### Redução de ruído

Não implementada, e fica assim. O único filtro sensível a contornos que o Sharp oferece é a mediana, e medi-a: sozinha, antes de qualquer compressão, destrói 21–68% do detalhe fino e baixa a pontuação para 8–15 dB (abaixo do alvo do slider a 50%). Não distingue ruído de textura.

### Encoders

| Formato | Testado | Decisão |
|---|---|---|
| WebP | presets `photo`/`picture`/`default`, `smartDeblock`, `smartSubsample`, effort 4/6 | Configuração mantida; `nearLossless` removido. Lossless continua na checkbox. |
| AVIF | 4:4:4 vs 4:2:0, effort 2/4/6/8/9, 10 bits | 4:4:4 sempre; effort 6 (4 nas tentativas do modo smart). 10 bits não é suportado pelos binários do Sharp. Não existe opção `tune` nesta versão. |
| JPEG | mozjpeg vs libjpeg-turbo, trellis, tabelas 0/2/3, 4:4:4 vs 4:2:0 | mozjpeg com os seus defaults (≈1 dB melhor que libjpeg-turbo). Croma: em modo smart codifica as duas e fica com a menor. |
| PNG | — | Sem perdas, inalterado. |

### Smart compression

Para cada imagem, procura por bisseção o menor número do encoder cujo resultado, **depois de descodificado**, atinge o alvo de qualidade contra a imagem processada sem perdas. Em vez de heurísticas sobre contornos, texturas e zonas lisas, mede o efeito real: a mesma meta de 22 dB pede AVIF q16 num produto sobre fundo liso e q81 em pele e linho.

Métrica: MS-SSIM (pesos publicados) em Y, Cb e Cr com pesos 6:1:1, com o termo de estrutura medido nos 20% piores blocos **que têm detalhe**. Esta última parte foi corrigida a meio: com média simples, um produto em fundo branco "passava" com o texto da etiqueta destruído.

SSIMULACRA2 e Butteraugli não foram integrados: não há nenhum dos dois nas dependências do projeto nem nesta máquina, e integrá-los exigiria um addon nativo por plataforma. Não verifiquei se existe um pacote npm fiável. A métrica atual é mais fraca do que SSIMULACRA2; os alvos foram conferidos a olho em recortes a 200%.

### Pré-visualização

Botões **100%** e **200%** na comparação: um píxel do ficheiro por píxel físico do ecrã (conta com `devicePixelRatio`), com `image-rendering: pixelated` nesses níveis para o Chromium não acrescentar suavização. Antes/depois partilham a mesma transformação. Verificado na app: ficheiro de 1500 px ocupa exatamente 1500 px físicos a 100%.

### Perfis

| Perfil | Slider | Alvo (dB) | Particularidades |
|---|---|---|---|
| Maximum Quality | 95 | 26,8 | croma 4:4:4 |
| Fashion Photography | 90 | 24,3 | croma 4:4:4 |
| E-commerce | 85 | 22,6 | |
| Balanced | 80 | 20,0 | padrão |
| AI Generated | 80 | 20,0 | sem sharpening |
| Maximum Compression | 65 | 18,0 | força AVIF |
| Lossless | — | — | WebP sem perdas (ou PNG) |
| Custom | — | — | ativa-se ao mexer em qualquer controlo |

Todos usam smart compression. Referência visual dos alvos: ~17 dB texto pequeno e grão de pele começam a perder-se; ~20 limpo; ~23 difícil de distinguir; 26+ indistinguível.

## 4. Resultados comparativos

Pontuação em dB contra a imagem sem perdas; "detalhe" é a fração do detalhe fino de luma que sobrevive.

**As tuas definições habituais vs o novo padrão (Balanced):**

| Imagem | Antes WebP 70% | Balanced WebP | Antes AVIF 70% | Balanced AVIF |
|---|---|---|---|---|
| Pele + linho, 1200×1600 | 58 KB · 14,5 dB · 79% | 244 KB · 20,3 dB · 95% | 100 KB · 18,7 dB · 76% | 153 KB · 20,4 dB · 87% |
| Cabelo + pele, 1000×1000 | 114 KB · 16,1 dB | 238 KB · 20,2 dB | 132 KB · 20,2 dB | 108 KB · 20,2 dB |
| Produto em fundo branco | 17 KB · 20,2 dB | 17 KB · 20,2 dB | 16 KB · 25,5 dB | 9 KB · 21,0 dB |
| Render suave (tipo IA) | 27 KB · 17,7 dB | 35 KB · 20,2 dB | 22 KB · 22,0 dB | 13 KB · 20,1 dB |

Leitura honesta: em WebP, a qualidade certa em imagens com textura custa ficheiros maiores do que antes — o blur era simplesmente falta de bits. Em AVIF, o Balanced dá qualidade igual ou melhor com ficheiros iguais ou menores, exceto na imagem mais difícil (pele + linho), onde também precisa de mais bits.

**Duas fotografias de moda reais** (as da secretária, geradas por IA; PNG de 3,2 MB e 2,5 MB):

| Imagem | Antes WebP 70% | Balanced WebP | Antes AVIF 70% | Balanced AVIF | Fashion AVIF |
|---|---|---|---|---|---|
| Malha canelada + pele, 1027×1531 | 212 KB · 15,9 dB | 385 KB · 20,2 dB | 212 KB · 19,8 dB | 210 KB · 20,1 dB | 370 KB · 24,5 dB |
| Casal, vestido e casaco, 1086×1448 | 90 KB · 15,0 dB · 89% | 208 KB · 20,4 dB | 121 KB · 19,2 dB | 130 KB · 20,2 dB | 252 KB · 24,4 dB |

Comportam-se como as imagens sintéticas mais exigentes: JPEG 70% dá 15,8 dB em ambas, abaixo do alvo de 18,4 dB que a escala associa ao 70, o que confirma que a escala está do lado conservador em fotografia de moda. WebP 90% passa de 1 484 → 749 KB e de 1 150 → 450 KB. Recortes a 200% conferidos a olho: a pele perde poros e sardas no WebP 70% antigo e mantém-nos nos perfis novos. Não foi preciso ajustar nenhum valor.

**Coerência do slider a 70% (pele + linho):** antes WebP 14,5 / AVIF 18,7 / JPEG 16,3 dB; agora 16,5 / 16,5 / 16,3.

**Fim do salto do WebP a 90%:** pele + linho 1 493 → 579 KB; cabelo + pele 1 035 → 440 KB; render 177 → 95 KB.

**AVIF, qualidade igual à de antes (70%):** cabelo + pele 132 → 103 KB (−22%); produto 16 → 12 KB (−25%); render 22 → 19 KB (−14%); pele + linho sem diferença.

**Tempo e memória, imagem de 16 MP (4000×4000):**

| Execução | Tempo | Pico de memória |
|---|---|---|
| Antes, WebP 70% | 3,0 s | 342 MB |
| Antes, AVIF 70% | 2,3 s | 501 MB |
| Agora, WebP 80% fixo | 1,2 s | 408 MB |
| Agora, WebP 80% smart | 21,5 s | 883 MB |
| Agora, AVIF 80% fixo | 4,4 s | 804 MB |
| Agora, AVIF 80% smart | 9,2 s | 1 279 MB |
| Agora, AVIF smart + resize 2000 px | 3,6 s | 809 MB |

O modo smart custa 2–7× o tempo e 2–3× a memória. A codificação corre nas threads do libvips; a métrica corre no processo principal e cede o controlo entre escalas. Não medi a fluidez da janela durante o modo smart com imagens muito grandes (acima de ~24 MP).

## 5. Configurações recomendadas

- **Moda e tecidos:** AVIF + Fashion Photography. É onde o AVIF mais ganha ao WebP (4:4:4 e ~3 dB a tamanho igual em textura).
- **E-commerce em fundo liso:** AVIF + E-commerce; WebP se precisares de compatibilidade mais larga.
- **Imagens de IA:** AVIF + AI Generated.
- **WebP em tecidos de cor saturada:** evita se puderes; o formato não tem 4:4:4 e em textura fina não chega ao alvo do Maximum Quality (fica no máximo do encoder).
- **Com resize:** Lanczos 3 com sharpening adaptativo ligado; Lanczos 2 se vires contornos escuros em produto sobre branco.

## 6. Limitações e o que não foi feito

- **Calibração feita com imagens sintéticas**, confirmada depois em apenas duas fotografias reais (ambas geradas por IA, ~1,5 MP). Faltam fotografias de câmara em alta resolução, com ruído de sensor, e produto em fundo branco. Usei alvos gerados localmente (tramas, malha, ganga, risca, cabelo, pele, gradiente, produto com texto) e um render do macOS em Display P3. Para repetir com mais imagens:

  ```bash
  node scripts/benchmark-images.ts /caminho/para/uma/pasta
  ```

  ```bash
  node scripts/benchmark-images.ts /caminho/para/uma/pasta --calibrate
  ```

- **Crop ainda passa por Canvas.** O crop em lote para um tamanho fixo redimensiona no Chromium, em espaço gama, antes de chegar ao Sharp. Sem perdas de compressão, mas fora do pipeline novo.
- **EXIF + resize** fica em espaço gama (o Sharp só transporta EXIF do ficheiro que descodifica).
- **Build web:** recebe a escala do slider, mas não tem smart compression, sharpening adaptativo nem resize linear.
- **Wide gamut:** imagens Display P3 são convertidas para sRGB, como antes. Não há opção para manter o perfil.
- **Definições guardadas:** quem tinha definições antigas começa uma vez no perfil Balanced (os números antigos já não significam o mesmo); formato, resize e limite de tamanho mantêm-se.
- **A app instalada em `/Applications` é a versão antiga** até fazeres novo build (`npm run electron:dist:mac`).
