# Architecture Decision Records (ADR)

本目录保存 PromptHub 跨子系统的长期架构决策记录。常规实现变更直接更新对应的 [子系统活文档](../subsystems/README.md)，仅在涉及跨端边界、持久化权威或难以回退的架构取舍时新增 ADR。

| ID | 标题 | 状态 | 关联子系统 |
| --- | --- | --- | --- |
| [ADR-20260801-001](ADR-20260801-001-web-agent-server-host-inventory.md) | Web Agent Server-Host Inventory Boundary | Superseded by ADR-20260802-001 | [web-mobile](../subsystems/web-mobile.md) |
| [ADR-20260802-001](ADR-20260802-001-web-agent-service-parity.md) | Self-Hosted Web Agent Service Parity | Accepted | [web-mobile](../subsystems/web-mobile.md) |
| [ADR-20260811-001](ADR-20260811-001-storage-authority-and-evolution.md) | Storage Authority And Evolution | Partially Superseded (SQLite client authority) | [storage-sync](../subsystems/storage-sync.md) |
| [ADR-20260820-001](ADR-20260820-001-desktop-settings-authority.md) | Desktop Settings Authority | Accepted (convergence in progress) | [desktop-shell](../subsystems/desktop-shell.md) |
