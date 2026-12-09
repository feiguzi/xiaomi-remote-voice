using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public sealed class XiaomiVoiceEndpointInfo {
    public string Id;
    public string Name;
    public override string ToString() { return Name + " [" + Id + "]"; }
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

    public static XiaomiVoiceEndpointInfo[] ListCaptureEndpoints() {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
        if (enumerator == null) throw new InvalidOperationException("IMMDeviceEnumerator was null");
        IMMDeviceCollection collection;
        int hr = enumerator.EnumAudioEndpoints(1, 1, out collection);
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

    public static XiaomiVoiceEndpointInfo FindCaptureEndpoint(string nameFragment) {
        foreach (var endpoint in ListCaptureEndpoints()) {
            if (endpoint != null && endpoint.Name != null && endpoint.Name.IndexOf(nameFragment, StringComparison.OrdinalIgnoreCase) >= 0) return endpoint;
        }
        return null;
    }

    public static XiaomiVoiceEndpointInfo GetDefaultCaptureEndpoint(int role) {
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorComObject();
        if (enumerator == null) throw new InvalidOperationException("IMMDeviceEnumerator was null");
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
}