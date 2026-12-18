package io.github.loren1997.vipvideoweb;

/** Address round trips without an Activity or an emulator. */
public final class RemoteAddressPadTest {
    public static void main(String[] args) {
        expect("", "");
        expect(" 192.168.1.20 ", "192.168.1.20");
        expect("10.0.0.", "10.0.0.");
        expect("http://192.168.1.20:3000", "192.168.1.20");
        expect("http://172.31.5.8:8080", "172.31.5.8:8080");
        expect("http://10.1.2.3:80", "10.1.2.3:80");
        for (String saved : new String[] {
                "http://192.168.1.20", "https://192.168.1.20:3000", "http://10.1.2.3:3000/path",
                "http://10.0.0.1:0", "http://8.8.8.8:3000", "http://nas.example:3000"
        }) expect(saved, "");
        System.out.println("RemoteAddressPad address fixtures passed");
    }

    private static void expect(String saved, String expected) {
        String draft = RemoteAddressPad.initialValue(saved);
        if (!draft.equals(expected)) throw new AssertionError(saved);
        if (saved.startsWith("http://") && !draft.isEmpty() && !EndpointPolicy.tvHome(draft).equals(saved))
            throw new AssertionError("Server address changed");
    }
}
