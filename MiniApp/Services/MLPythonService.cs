using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;

namespace ValutaBot.MiniApp;

/// <summary>
/// Calls the Python Neural Brain (PatchTST DualStream) ML microservice via HTTP.
/// Static service using the shared HttpClient from MiniAppController.
/// Falls back gracefully using Polly Resilience Pipeline if the service is unavailable.
/// </summary>
public static class MLPythonService
{
    private static string _baseUrl = string.Empty;
    private static IHttpClientFactory? _httpFactory;

    public static void SetFactory(IHttpClientFactory? factory) => _httpFactory = factory;

    /// <summary>Raw outcome of a contract probe against /predict (status code is preserved, unlike PredictAsync which swallows it).</summary>
    public record MlContractProbe(bool ServiceConfigured, int? StatusCode, MLPythonPrediction? Prediction, string? Error, long ElapsedMs);

    /// <summary>
    /// Chaos-audit probe: sends the same payload shape the live pipeline sends, but returns the HTTP status
    /// so contract violations (e.g. 422 for too few candles) are visible instead of being silently turned into null.
    /// Never throws; never touches bot state.
    /// </summary>
    public static async Task<MlContractProbe> ProbeContractAsync(
        string symbol, string interval,
        MiniAppController.OhlcCandle[] candles,
        MiniAppController.OhlcCandle[]? mtfCandles,
        CancellationToken ct,
        object? macroContext = null)
    {
        if (string.IsNullOrWhiteSpace(_baseUrl) || _httpFactory == null)
            return new MlContractProbe(false, null, null, "ML service not configured", 0);

        var sw = Stopwatch.StartNew();
        try
        {
            object Map(MiniAppController.OhlcCandle[] src) => src.Select(c => new {
                openTime = new DateTimeOffset(DateTime.SpecifyKind(c.Timestamp, DateTimeKind.Utc)).ToUnixTimeSeconds(),
                open = c.Open, high = c.High, low = c.Low, close = c.Close, volume = c.Volume
            }).ToArray();

            object payload = new
            {
                symbol = MapSymbol(symbol, true), interval, candles = Map(candles), is_forex = true,
                mtf_candles = (mtfCandles != null && mtfCandles.Length > 0) ? Map(mtfCandles) : null,
                smc_bos_dir = "NONE", smc_has_ob = false, smc_ob_type = "NONE",
                smc_has_fvg = false, smc_fvg_type = "NONE", smc_has_swp = false, smc_swp_dir = "NONE",
                of_delta_ratio = 1.0, of_state = "NEUTRAL", macro_context = macroContext
            };

            using var content = new ByteArrayContent(JsonSerializer.SerializeToUtf8Bytes(payload));
            content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            var client = _httpFactory.CreateClient("MLPythonService");
            var response = await client.PostAsync(new Uri($"{_baseUrl}/predict"), content, ct);
            sw.Stop();

            var body = await response.Content.ReadAsStringAsync(ct);
            if (!response.IsSuccessStatusCode)
                return new MlContractProbe(true, (int)response.StatusCode, null, body.Length > 200 ? body[..200] : body, sw.ElapsedMilliseconds);

            var pred = JsonSerializer.Deserialize<MLPythonPrediction>(body, _jsonOptions);
            return new MlContractProbe(true, (int)response.StatusCode, pred, null, sw.ElapsedMilliseconds);
        }
        catch (Exception ex)
        {
            sw.Stop();
            return new MlContractProbe(true, null, null, $"{ex.GetType().Name}: {ex.Message}", sw.ElapsedMilliseconds);
        }
    }
    private static Process? _mlProcess; // Track to prevent zombie leaks
    private static int _exitHookRegistered = 0;

    public static void StopProcess()
    {
        try
        {
            if (_mlProcess != null && !_mlProcess.HasExited)
            {
                BotLogger.Info($"[MLPython] Gracefully terminating Python service tree (PID: {_mlProcess.Id})...");
                _mlProcess.Kill(entireProcessTree: true);
            }
        }
        catch { /* Ignore kill errors during shutdown */ }
    }


    private static readonly JsonSerializerOptions _jsonOptions = new() { 
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower 
    };

    static MLPythonService()
    {
        // Note: HttpClient instances are obtained via IHttpClientFactory to benefit from Polly policies.
    }

    public record MLPythonPrediction(
        string Direction,
        double Confidence,
        string ModelVersion,
        double? Accuracy,
        double? Auc,
        int? NTrain,
        double? VarianceEstimate = null,
        double? RawConfidence = null,
        int? HorizonCandles = null,
        System.Collections.Generic.List<string>? TopFeatures = null,
        [property: JsonPropertyName("raw_uncapped_prob")] double? RawUncappedProb = null,
        [property: JsonPropertyName("meta_calibrated")] bool MetaCalibrated = false,
        [property: JsonPropertyName("base_ml_prob")] double? BaseMlProb = null,
        [property: JsonPropertyName("shadow_challenger_dir")] string? ShadowChallengerDir = null,
        [property: JsonPropertyName("shadow_challenger_prob")] double? ShadowChallengerProb = null,
        [property: JsonPropertyName("expert_std")] double? ExpertStd = null,
        [property: JsonPropertyName("expert_agreement")] double? ExpertAgreement = null
    );

    public static void Init(string? baseUrl)
    {
        _baseUrl = (baseUrl ?? string.Empty).TrimEnd('/');
        if (!string.IsNullOrWhiteSpace(_baseUrl))
        {
            BotLogger.Info($"[MLPython] Service URL: {_baseUrl}");
            if (_baseUrl.Contains("localhost") || _baseUrl.Contains("127.0.0.1"))
            {
                EnsureLocalPythonServiceRunning();
            }
        }
        else
        {
            BotLogger.Info("[MLPython] No ML_SERVICE_URL configured — Python ML disabled.");
        }
    }

    // FIX R4-#2: volatile ensures write is immediately visible to the watchdog thread (ARM64 memory model).
    private static volatile CancellationTokenSource? _watchdogCts;
    private static int _isLaunching = 0; // Lock to prevent multiple spawns

    private static void EnsureLocalPythonServiceRunning()
    {
        // On Railway (and any container orchestrator) the watchdog must NOT run:
        // the orchestrator already handles process restarts via health checks.
        // A competing C# watchdog would cause kill/restart races and prevent recovery.
        // SRE-FIX: On Railway, do not skip process launch if Python is on localhost.
        // Only skip the background health watchdog loop to avoid restart wars.

        if (Interlocked.CompareExchange(ref _isLaunching, 1, 0) != 0)
            return;

        Task.Run(async () =>
        {
            try
            {
                try
                {
                    var testClient = _httpFactory?.CreateClient("MLPythonService");
                    if (testClient != null) 
                    {
                        testClient.Timeout = TimeSpan.FromSeconds(3);
                        var res = await testClient.GetAsync(new Uri($"{_baseUrl}/health"));
                        if (res.IsSuccessStatusCode)
                        {
                            BotLogger.Info("[MLPython] Local Neural Brain service is active.");
                            StartPythonWatchdog();
                            return;
                        }
                    }
                }
                catch
                {
                    // Not running yet -> try launching
                }

                LaunchPythonProcess();
                if (!IsRunningOnRailway())
                {
                    StartPythonWatchdog();
                }
            }
            finally
            {
                Interlocked.Exchange(ref _isLaunching, 0);
            }
        });
    }

    /// <summary>
    /// Returns true when running inside Railway (or any platform that sets RAILWAY_ENVIRONMENT).
    /// Used to disable the local Python watchdog which conflicts with container-level restarts.
    /// </summary>
    private static bool IsRunningOnRailway() =>
        !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("RAILWAY_ENVIRONMENT")) ||
        !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("RAILWAY_SERVICE_NAME")) ||
        !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("RAILWAY_PROJECT_ID"));

    private static void LaunchPythonProcess()
    {
        try
        {
            string mlDir = Path.Combine(Directory.GetCurrentDirectory(), "ml_service");
            string mainScript = Path.Combine(mlDir, "main.py");

            if (!File.Exists(mainScript))
            {
                mlDir = Path.Combine(AppContext.BaseDirectory, "ml_service");
                mainScript = Path.Combine(mlDir, "main.py");
            }

            if (File.Exists(mainScript))
            {
                BotLogger.Info("[MLPython] Auto-starting Python Neural Brain microservice...");
                bool isWindows = System.Runtime.InteropServices.RuntimeInformation.IsOSPlatform(
                    System.Runtime.InteropServices.OSPlatform.Windows);
                var psi = new ProcessStartInfo
                {
                    FileName         = isWindows ? "py" : "python3",
                    Arguments        = $"\"{mainScript}\"",
                    WorkingDirectory = mlDir,
                    UseShellExecute  = false,
                    CreateNoWindow   = true
                };

                _mlProcess = Process.Start(psi);
                if (_mlProcess != null)
                {
                    BotLogger.Info($"[MLPython] Python service started (PID: {_mlProcess.Id}).");

                    // FIX: Ensure Python process is killed when C# app exits.
                    if (Interlocked.Exchange(ref _exitHookRegistered, 1) == 0)
                    {
                        AppDomain.CurrentDomain.ProcessExit += (_, _) =>
                        {
                            try
                            {
                                if (_mlProcess != null && !_mlProcess.HasExited)
                                {
                                    BotLogger.Info($"[MLPython] Terminating Python service tree (PID: {_mlProcess.Id})...");
                                    _mlProcess.Kill(entireProcessTree: true);
                                }
                            }
                            catch { /* Ignore kill errors during shutdown */ }
                        };
                    }
                }
            }
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[MLPython] Local auto-start notice: {ex.Message}");
        }
    }

    /// <summary>
    /// FIX 3 (2026-09-13): Background watchdog that pings /health every 60s.
    /// After 3 consecutive failures, kills the stale Python process and relaunches it.
    /// Prevents silent ML degradation when Python crashes mid-session.
    /// Only runs for localhost — on Railway, the container orchestrator handles restarts.
    /// </summary>
    private static void StartPythonWatchdog()
    {
        _watchdogCts?.Cancel();
        _watchdogCts?.Dispose();
        _watchdogCts = new CancellationTokenSource();
        var token = _watchdogCts.Token;

        _ = Task.Run(async () =>
        {
            const int CheckIntervalSeconds  = 60;
            const int HealthTimeoutSeconds  = 5;
            const int MaxConsecutiveFails   = 3;
            const int RestartCooldownMs     = 8_000; // Wait for Python to bind port

            int consecutiveFails = 0;

            using var timer = new PeriodicTimer(TimeSpan.FromSeconds(CheckIntervalSeconds));
            while (!token.IsCancellationRequested)
            {
                try { await timer.WaitForNextTickAsync(token); }
                catch (OperationCanceledException) { break; }

                try
                {
                    var hc = _httpFactory?.CreateClient("MLPythonService");
                    if (hc != null) 
                    {
                        // FIX R4-#3: Use CancellationToken instead of hc.Timeout on a factory-managed client.
                        // Setting HttpClient.Timeout on an IHttpClientFactory instance is not recommended
                        // and bypasses Polly pipeline. CancellationToken integrates correctly with both.
                        using var healthTimeoutCts = CancellationTokenSource.CreateLinkedTokenSource(token);
                        healthTimeoutCts.CancelAfter(TimeSpan.FromSeconds(HealthTimeoutSeconds));
                        var resp = await hc.GetAsync(new Uri($"{_baseUrl}/health"), healthTimeoutCts.Token);

                        if (resp.IsSuccessStatusCode)
                        {
                            if (consecutiveFails > 0)
                                BotLogger.Info($"[MLPython Watchdog] Service recovered after {consecutiveFails} failed check(s).");
                            consecutiveFails = 0;
                        }
                        else
                        {
                            consecutiveFails++;
                            BotLogger.Warn($"[MLPython Watchdog] Health check returned {(int)resp.StatusCode} ({consecutiveFails}/{MaxConsecutiveFails}).");
                        }
                    }
                    else
                    {
                        BotLogger.Warn("[MLPython Watchdog] IHttpClientFactory not initialized yet.");
                        consecutiveFails++;
                    }
                }
                catch (OperationCanceledException) { break; }
                catch
                {
                    consecutiveFails++;
                    BotLogger.Warn($"[MLPython Watchdog] Health check failed ({consecutiveFails}/{MaxConsecutiveFails}).");
                }

                if (consecutiveFails >= MaxConsecutiveFails)
                {
                    BotLogger.Warn($"[MLPython Watchdog] {MaxConsecutiveFails} consecutive failures — restarting Python service.");
                    consecutiveFails = 0;

                    // Kill stale process
                    bool killSuccess = true;
                    try
                    {
                        if (_mlProcess != null && !_mlProcess.HasExited)
                        {
                            BotLogger.Warn($"[MLPython] Watchdog killing stale Python service tree (PID: {_mlProcess.Id})...");
                            _mlProcess.Kill(entireProcessTree: true);
                        }
                    }
                    catch (Exception killEx) 
                    { 
                        BotLogger.Error($"[MLPython] Watchdog failed to kill stale Python service. Aborting relaunch to prevent zombie leak.", killEx);
                        killSuccess = false;
                    }

                    if (killSuccess)
                    {
                        await Task.Delay(1000, token); // brief pause before relaunch
                        LaunchPythonProcess();
                    }
                    await Task.Delay(RestartCooldownMs, token); // wait for port binding
                }
            }
        }, token);
    }


    private static string MapSymbol(string symbol, bool isForex)
    {
        string baseSym = symbol.ToUpper().Replace("/", "").Replace("-", "").Replace("_OTC", "").Replace(" OTC", "");
        if (!isForex)
            return baseSym;
        
        if (baseSym.Length == 6 && !baseSym.EndsWith("USDT"))
        {
            return baseSym;
        }
        return baseSym;
    }

    private static object[] MapCandlesForPython(MiniAppController.OhlcCandle[] source) =>
        source.Select(c => new
        {
            openTime = new DateTimeOffset(DateTime.SpecifyKind(c.Timestamp, DateTimeKind.Utc)).ToUnixTimeSeconds(),
            open = c.Open,
            high = c.High,
            low = c.Low,
            close = c.Close,
            volume = c.Volume
        }).Cast<object>().ToArray();

    public static async Task<MLPythonPrediction?> PredictAsync(
        string symbol,
        string interval,
        MiniAppController.OhlcCandle[] candles,
        bool isForex = false,
        MiniAppController.OhlcCandle[]? mtfCandles = null,
        ValutaBot.MiniApp.SmcEngine.SmcAnalysisResult? smcResult = null,
        object? macroContext = null,
        CancellationToken ct = default,
        MiniAppController.OhlcCandle[]? microCandles = null)
    {
        if (string.IsNullOrWhiteSpace(_baseUrl))
            return null;

        try
        {
            var binanceSymbol = MapSymbol(symbol, isForex);
            var mappedCandles = MapCandlesForPython(candles);

            var payload = new Dictionary<string, object?>
            {
                ["symbol"] = binanceSymbol,
                ["interval"] = interval,
                ["candles"] = mappedCandles,
                ["is_forex"] = isForex,
                ["smc_bos_dir"] = smcResult?.BosDirection ?? "NONE",
                ["smc_has_ob"] = smcResult?.HasOrderBlock ?? false,
                ["smc_ob_type"] = smcResult?.OrderBlockType ?? "NONE",
                ["smc_has_fvg"] = smcResult?.HasFvg ?? false,
                ["smc_fvg_type"] = smcResult?.FvgType ?? "NONE",
                ["smc_has_swp"] = smcResult?.HasLiquiditySweep ?? false,
                ["smc_swp_dir"] = smcResult?.SweepDirection ?? "NONE",
                ["of_delta_ratio"] = 1.0,
                ["of_state"] = "NEUTRAL",
                ["macro_context"] = macroContext
            };

            if (mtfCandles != null && mtfCandles.Length > 0)
                payload["mtf_candles"] = MapCandlesForPython(mtfCandles);

            if (microCandles != null && microCandles.Length > 0)
                payload["micro_candles"] = MapCandlesForPython(microCandles);

            byte[] jsonBytes = JsonSerializer.SerializeToUtf8Bytes(payload);
            using var content = new ByteArrayContent(jsonBytes);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/json");

            int timeoutMs = interval.StartsWith("s", StringComparison.OrdinalIgnoreCase) ? 1800 : 4000;
            using var timeoutCts = new CancellationTokenSource(timeoutMs);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);
            var client = _httpFactory?.CreateClient("MLPythonService") ?? throw new InvalidOperationException("HttpFactory not set");
            var sw = System.Diagnostics.Stopwatch.StartNew();
            var response = await client.PostAsync(new Uri($"{_baseUrl}/predict"), content, linkedCts.Token);
            sw.Stop();
            
            if (response.StatusCode == System.Net.HttpStatusCode.ServiceUnavailable)
            {
                return null;
            }
            if (!response.IsSuccessStatusCode)
            {
                return null;
            }
            
            var responseBody = await response.Content.ReadAsStringAsync(linkedCts.Token);
            BotLogger.Info($"[MLPythonService] PredictAsync completed in {sw.ElapsedMilliseconds}ms for {symbol} {interval}");
            var result = JsonSerializer.Deserialize<MLPythonPrediction>(responseBody, _jsonOptions);
            
            // Fix #3: Previously returned null for NEUTRAL direction, causing mlScore=0.
            // Now ALWAYS return the prediction so ConfluenceMatrixEngine gets the real
            // raw_confidence even when the ML is uncertain (prob near 0.5).
            // The Confluence Matrix uses RawConfidence to compute mlScore = (rawProb-0.5)*2,
            // which correctly contributes a near-zero (but not zero) signal when ML is neutral.
            if (result != null)
            {
                string smcBos = smcResult?.BosDirection ?? "NONE";
                string smcOb = (smcResult?.OrderBlockType != null) ? "OB_PRESENT" : "NO_OB";
                double ofRat = 0.0;
                
                BotLogger.Info($"[ML Insights] {binanceSymbol}/{interval} | СЦЕНАРИЙ: Слом={smcBos}, Блок={smcOb}, ОФ={ofRat:F1} | ВЕРДИКТ: {result.Direction} (Уверенность: {result.Confidence*100:F1}%) | RawConf: {result.RawConfidence:F4} [v:{result.ModelVersion}]");
                return new MLPythonPrediction(
                    Direction:        result.Direction,
                    Confidence:       result.Confidence,
                    ModelVersion:     result.ModelVersion,
                    Accuracy:         result.Accuracy,
                    Auc:              result.Auc,
                    NTrain:           result.NTrain,
                    VarianceEstimate: result.VarianceEstimate,
                    RawConfidence:    result.RawConfidence,
                    HorizonCandles:   result.HorizonCandles,
                    TopFeatures:      result.TopFeatures,
                    RawUncappedProb:  result.RawUncappedProb,
                    MetaCalibrated:   result.MetaCalibrated,
                    BaseMlProb:       result.BaseMlProb,
                    ShadowChallengerDir:  result.ShadowChallengerDir,
                    ShadowChallengerProb: result.ShadowChallengerProb,
                    ExpertStd:        result.ExpertStd,
                    ExpertAgreement:  result.ExpertAgreement
                );
            }
            return null;
        }
        catch (OperationCanceledException)
        {
            BotLogger.Warn($"[MLPython] PredictAsync timed out after deadline for {symbol} {interval}");
            return null;
        }
        catch (Polly.CircuitBreaker.BrokenCircuitException)
        {
            return null; 
        }
        catch (Exception ex)
        {
            BotLogger.Warn($"[MLPython] Pipeline execution failed: {ex.Message}");
            return null;
        }
    }
}

