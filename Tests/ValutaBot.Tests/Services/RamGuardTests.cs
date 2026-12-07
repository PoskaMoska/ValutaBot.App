using System;
using System.IO;
using ValutaBot.App.MiniApp.Services;
using Xunit;

namespace ValutaBot.Tests.Services;

public class RamGuardTests
{
    [Fact]
    public void ResolveContainerLimitMb_IgnoresGcHeapHardLimitNarrowingWhenCgroupMissing()
    {
        long limitMb = SelfDiagnosticService.ResolveContainerLimitMb(
            cgroupV2Path: Path.Combine(Path.GetTempPath(), $"missing_cg2_{Guid.NewGuid()}"),
            cgroupV1Path: Path.Combine(Path.GetTempPath(), $"missing_cg1_{Guid.NewGuid()}"),
            gcHeapHardLimitEnv: "0x10000000",
            gcTotalAvailableBytes: 256L * 1024 * 1024);

        Assert.Equal(1024, limitMb);
    }

    [Fact]
    public void ResolveContainerLimitMb_ReadsExplicitCgroupV2LimitAndHandlesUnlimitedMax()
    {
        string cgMax = Path.GetTempFileName();
        string cg512 = Path.GetTempFileName();
        try
        {
            File.WriteAllText(cgMax, "max\n");
            Assert.Equal(1024, SelfDiagnosticService.ResolveContainerLimitMb(
                cgroupV2Path: cgMax,
                cgroupV1Path: null,
                gcHeapHardLimitEnv: "0x10000000"));

            File.WriteAllText(cg512, (512L * 1024 * 1024).ToString());
            Assert.Equal(512, SelfDiagnosticService.ResolveContainerLimitMb(
                cgroupV2Path: cg512,
                cgroupV1Path: null,
                gcHeapHardLimitEnv: "0x10000000"));
        }
        finally
        {
            File.Delete(cgMax);
            File.Delete(cg512);
        }
    }

    [Fact]
    public void ComputeRamGuardThresholds_NeverSetsTier3BelowNormal320MbProcessBaseline()
    {
        var remoteMlDefault = SelfDiagnosticService.ComputeRamGuardThresholds(1024, hasExternalMlService: true);
        Assert.Equal(921, remoteMlDefault.NetProcessBudgetMb);
        Assert.True(remoteMlDefault.Tier1Mb >= 600);
        Assert.True(remoteMlDefault.Tier3Mb >= 800);

        var tight512RemoteMl = SelfDiagnosticService.ComputeRamGuardThresholds(512, hasExternalMlService: true);
        Assert.True(tight512RemoteMl.Tier3Mb > 350);

        var tinyClamped = SelfDiagnosticService.ComputeRamGuardThresholds(256, hasExternalMlService: false);
        Assert.True(tinyClamped.Tier3Mb > 310);
    }
}
