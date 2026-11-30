"""Only active loopback interfaces satisfy the OCI network requirement."""
import oci_offline_boundary as boundary


def test_down_kernel_tunnels_are_not_active_routes():
    assert boundary.only_active_loopback([0x49, 0x80, 0x80, 0x1000])
    assert not boundary.only_active_loopback([0x49, 0x1001])
    assert not boundary.only_active_loopback([0x8, 0x80])


def test_any_routable_address_rejects_the_boundary(monkeypatch):
    seen = []
    monkeypatch.setattr(boundary, "interface_flags", lambda: [0x49, 0x80])

    def routable(family, address):
        seen.append(address)
        return family == boundary.socket.AF_INET6

    monkeypatch.setattr(boundary, "has_route", routable)
    assert not boundary.network_boundary()
    assert seen == ["192.0.2.1", "2001:db8::1"]
