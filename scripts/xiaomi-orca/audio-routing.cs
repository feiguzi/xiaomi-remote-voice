using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public sealed class XiaomiVoiceEndpointInfo {
    public string Id;
    public string Name;
    public override string ToString() { return Name + " [" + Id + "]"; }
}

public sealed class XiaomiVoicePlaybackState {
    public string Id;
    public string Name;
    public bool Muted;
    public override string ToString() { return Name + (Muted ? " (muted)" : " (unmuted)"); }
}

public static class XiaomiVoiceAudioRouting {
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumeratorComObject { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceCollection {
        int GetCount(out int count);
        int Item(int index, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice {
        int Activate(ref Guid id, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
        int OpenPropertyStore(int access, out IPropertyStore properties);
        int GetId(out IntPtr id);
        int GetState(out int state);
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore {
        int GetCount(out uint count);
        int GetAt(uint index, out PROPERTYKEY key);
        int GetValue(ref PROPERTYKEY key, out PROPVARIANT value);
        int SetValue(ref PROPERTYKEY key, ref PROPVARIANT value);
        int Commit();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROPERTYKEY {
        public Guid fmtid;
        public uint pid;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct PROPVARIANT {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public IntPtr pointer;
    }

    [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
    private class PolicyConfigClient { }

    [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPolicyConfig {
        int GetMixFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId, out IntPtr format);
        int GetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId, int isDefault, out IntPtr format);
        int ResetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId);
        int SetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string deviceId, IntPtr endpointFormat, IntPtr mixFormat);
        int GetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string deviceId, int isDefault, out long defaultPeriod, out long minimumPeriod);
        int SetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string deviceId, ref long period);
        int GetShareMode([MarshalAs(UnmanagedType.LPWStr)] string deviceId, out IntPtr mode);
        int SetShareMode([MarshalAs(UnmanagedType.LPWStr)] string deviceId, IntPtr mode);
        int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string deviceId, ref PROPERTYKEY key, out PROPVARIANT value);
        int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string deviceId, ref PROPERTYKEY key, ref PROPVARIANT value);
        int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string deviceId, int role);
        int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string deviceId, int visible);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioEndpointVolume {
        int RegisterControlChangeNotify(IntPtr notify);
        int UnregisterControlChangeNotify(IntPtr notify);
        int GetChannelCount(out uint channelCount);
        int SetMasterVolumeLevel(float level, ref Guid eventContext);
        int SetMasterVolumeLevelScalar(float level, ref Guid eventContext);
        int GetMasterVolumeLevel(out float level);
        int GetMasterVolumeLevelScalar(out float level);
        int SetChannelVolumeLevel(uint channelNumber, float level, ref Guid eventContext);
        int SetChannelVolumeLevelScalar(uint channelNumber, float level, ref Guid eventContext);
        int GetChannelVolumeLevel(uint channelNumber, out float level);
        int GetChannelVolumeLevelScalar(uint channelNumber, out float level);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid eventContext);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
        int GetVolumeStepInfo(out uint step, out uint stepCount);
        int VolumeStepUp(ref Guid eventContext);
        int VolumeStepDown(ref Guid eventContext);
        int QueryHardwareSupport(out uint hardwareSupportMask);
        int GetVolumeRange(out float minimum, out float maximum, out float increment);
    }

    private static readonly PROPERTYKEY FriendlyNameKey = new PROPERTYKEY {
        fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"),
        pid = 14
    };

    private static string ReadString(IPropertyStore properties, ref PROPERTYKEY key) {
        if (properties == null) throw new InvalidOperationException("IPropertyStore was null");
        PROPVARIANT value;
        int hr = properties.GetValue(ref key, out value);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        try {
            return value.pointer == IntPtr.Zero ? string.Empty : Marshal.PtrToStringUni(value.pointer);
        } finally {
            if (value.pointer != IntPtr.Zero) Marshal.FreeCoTaskMem(value.pointer);
        }
    }

    private static XiaomiVoiceEndpointInfo ReadEndpoint(IMMDevice device) {
        IntPtr idPointer;
        int hr = device.GetId(out idPointer);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        string id = idPointer == IntPtr.Zero ? string.Empty : Marshal.PtrToStringUni(idPointer);
        if (idPointer != IntPtr.Zero) Marshal.FreeCoTaskMem(idPointer);
        if (id == null) id = string.Empty;

        IPropertyStore properties;
        hr = device.OpenPropertyStore(0, out properties);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        if (properties == null) throw new InvalidOperationException("OpenPropertyStore returned null");
        var key = FriendlyNameKey;
        string name = ReadString(properties, ref key);
        if (name == null) throw new InvalidOperationException("Friendly name was null");
        return new XiaomiVoiceEndpointInfo { Id = id, Name = name };
    }

    private static IMMDeviceEnumerator CreateEnumerator() {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
        if (enumerator == null) throw new InvalidOperationException("IMMDeviceEnumerator was null");
        return enumerator;
    }

    private static XiaomiVoiceEndpointInfo[] ListEndpoints(int dataFlow) {
        var enumerator = CreateEnumerator();
        IMMDeviceCollection collection;
        int hr = enumerator.EnumAudioEndpoints(dataFlow, 1, out collection);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        if (collection == null) throw new InvalidOperationException("IMMDeviceCollection was null");
        int count;
        hr = collection.GetCount(out count);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        var endpoints = new List<XiaomiVoiceEndpointInfo>();
        for (int index = 0; index < count; index++) {
            IMMDevice device;
            hr = collection.Item(index, out device);
            if (hr != 0) Marshal.ThrowExceptionForHR(hr);
            if (device == null) throw new InvalidOperationException("IMMDevice was null at index " + index);
            endpoints.Add(ReadEndpoint(device));
        }
        return endpoints.ToArray();
    }

    private static IMMDevice GetDefaultRenderDevice() {
        var enumerator = CreateEnumerator();
        IMMDevice device;
        int hr = enumerator.GetDefaultAudioEndpoint(0, 0, out device);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        if (device == null) throw new InvalidOperationException("Default render device was null");
        return device;
    }

    private static IMMDevice FindRenderDevice(string deviceId) {
        if (string.IsNullOrWhiteSpace(deviceId)) return GetDefaultRenderDevice();
        var enumerator = CreateEnumerator();
        IMMDeviceCollection collection;
        int hr = enumerator.EnumAudioEndpoints(0, 1, out collection);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        if (collection == null) throw new InvalidOperationException("IMMDeviceCollection was null");
        int count;
        hr = collection.GetCount(out count);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        for (int index = 0; index < count; index++) {
            IMMDevice device;
            hr = collection.Item(index, out device);
            if (hr != 0) Marshal.ThrowExceptionForHR(hr);
            if (device == null) continue;
            var endpoint = ReadEndpoint(device);
            if (string.Equals(endpoint.Id, deviceId, StringComparison.OrdinalIgnoreCase)) return device;
        }
        return null;
    }

    private static IAudioEndpointVolume ActivateEndpointVolume(IMMDevice device) {
        Guid iid = typeof(IAudioEndpointVolume).GUID;
        object instance;
        int hr = device.Activate(ref iid, 23, IntPtr.Zero, out instance);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        var volume = instance as IAudioEndpointVolume;
        if (volume == null) throw new InvalidOperationException("IAudioEndpointVolume activation returned null");
        return volume;
    }

    private static XiaomiVoicePlaybackState ReadPlaybackState(IMMDevice device) {
        if (device == null) throw new InvalidOperationException("Render device was null");
        var endpoint = ReadEndpoint(device);
        var volume = ActivateEndpointVolume(device);
        bool muted;
        int hr = volume.GetMute(out muted);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        return new XiaomiVoicePlaybackState { Id = endpoint.Id, Name = endpoint.Name, Muted = muted };
    }

    public static XiaomiVoiceEndpointInfo[] ListCaptureEndpoints() {
        return ListEndpoints(1);
    }

    public static XiaomiVoiceEndpointInfo FindCaptureEndpoint(string nameFragment) {
        foreach (var endpoint in ListCaptureEndpoints()) {
            if (endpoint != null && endpoint.Name != null && endpoint.Name.IndexOf(nameFragment, StringComparison.OrdinalIgnoreCase) >= 0) return endpoint;
        }
        return null;
    }

    public static XiaomiVoiceEndpointInfo GetDefaultCaptureEndpoint(int role) {
        var enumerator = CreateEnumerator();
        IMMDevice device;
        int hr = enumerator.GetDefaultAudioEndpoint(1, role, out device);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        return ReadEndpoint(device);
    }

    public static string SetDefaultCaptureEndpoint(string deviceId) {
        var policy = (IPolicyConfig)new PolicyConfigClient();
        for (int role = 0; role <= 2; role++) {
            int hr = policy.SetDefaultEndpoint(deviceId, role);
            if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        }
        return GetDefaultCaptureEndpoint(0).Name;
    }

    public static XiaomiVoicePlaybackState GetDefaultRenderState() {
        return ReadPlaybackState(GetDefaultRenderDevice());
    }

    public static XiaomiVoicePlaybackState GetRenderState(string deviceId) {
        var device = FindRenderDevice(deviceId);
        return device == null ? null : ReadPlaybackState(device);
    }

    public static XiaomiVoicePlaybackState SetRenderMute(string deviceId, bool muted) {
        var device = FindRenderDevice(deviceId);
        if (device == null) throw new InvalidOperationException("Render endpoint was not found");
        var volume = ActivateEndpointVolume(device);
        Guid eventContext = Guid.Empty;
        int hr = volume.SetMute(muted, ref eventContext);
        if (hr != 0) Marshal.ThrowExceptionForHR(hr);
        return ReadPlaybackState(device);
    }
}