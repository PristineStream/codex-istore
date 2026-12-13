include $(TOPDIR)/rules.mk

PKG_VERSION:=0.3.6
PKG_RELEASE:=1
PKG_PO_VERSION:=$(PKG_VERSION)-r$(PKG_RELEASE)
PKG_LICENSE:=Apache-2.0
PKG_MAINTAINER:=PristineStream

LUCI_TITLE:=Codex Workspace for iStoreOS (community plugin)
LUCI_PKGARCH:=x86_64
LUCI_DEPENDS:=+luci-base +rpcd +curl +ca-bundle +openssl-util +tar

ifeq ($(CONFIG_USE_APK),y)
  LUCI_DEPENDS+=+libstdcpp +libgcc +git
  NODE_VERSION:=22.24.0
  NODE_DIST:=node-v$(NODE_VERSION)-linux-x64-musl
  NODE_PATH:=/usr/share/codex-istore/node

  define Download/codex-istore-node
    URL:=https://nodejs.org/dist/v$(NODE_VERSION)
    FILE:=$(NODE_DIST).tar.xz
    HASH:=c2f57509e3fc2d1582f2a5ce59c8bac8fbc09668ca1527e8568ecbcb7e32ee49
  endef

  define Build/Prepare/luci-app-codex-istore
	$(INSTALL_DIR) $(PKG_BUILD_DIR)/root$(NODE_PATH)
	$(TAR) -xJf $(DL_DIR)/$(NODE_DIST).tar.xz --strip-components=1 \
		-C $(PKG_BUILD_DIR)/root$(NODE_PATH) $(NODE_DIST)/bin/node $(NODE_DIST)/LICENSE
	$(STAGING_DIR_HOST)/bin/patchelf --replace-needed libc.musl-x86_64.so.1 libc.so \
		$(PKG_BUILD_DIR)/root$(NODE_PATH)/bin/node
	$(SED) 's|/usr/bin/node|$(NODE_PATH)/bin/node|' \
		$(PKG_BUILD_DIR)/root/etc/init.d/codex-istore \
		$(PKG_BUILD_DIR)/root/usr/libexec/rpcd/luci.codex-istore
  endef
else
  LUCI_DEPENDS+=+node +git
endif

define Package/luci-app-codex-istore/postinst
helper="$${IPKG_INSTROOT}/usr/share/codex-istore/register-desktop.sh"
if [ -x "$$helper" ]; then
	"$$helper" register || exit $$?
fi
[ -n "$${IPKG_INSTROOT}" ] && exit 0
rm -f /tmp/luci-indexcache.*
rm -rf /tmp/luci-modulecache/
/etc/init.d/rpcd reload 2>/dev/null || true
exit 0
endef

define Package/luci-app-codex-istore/prerm
helper="$${IPKG_INSTROOT}/usr/share/codex-istore/register-desktop.sh"
[ ! -x "$$helper" ] || "$$helper" unregister
endef

include $(TOPDIR)/feeds/luci/luci.mk

ifeq ($(CONFIG_USE_APK),y)
  $(eval $(call Download,codex-istore-node))
endif

# call BuildPackage - OpenWrt buildroot signature
