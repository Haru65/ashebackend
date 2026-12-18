const mqttService = require('../services/mqttService');
const socketService = require('../services/socketService');
const alarmMonitoringService = require('../services/alarmMonitoringService');
const { secondsToHHMMSS, hhmmssToSeconds, ensureLoggingIntervalFormat } = require('../utils/timeConverter');
const Device = require('../models/Device');
const DeviceHistory = require('../models/DeviceHistory');
const { reverseGeocode } = require('../services/geolocationService');

const isValidCoordinatePair = (latitude, longitude) => (
  Number.isFinite(latitude)
  && Number.isFinite(longitude)
  && latitude >= -90
  && latitude <= 90
  && longitude >= -180
  && longitude <= 180
  && (latitude !== 0 || longitude !== 0)
);

const isInsideIndiaBounds = (latitude, longitude) => (
  latitude >= 6 && latitude <= 38.5 && longitude >= 68 && longitude <= 98
);

const normalizeMapCoordinates = (latitudeValue, longitudeValue) => {
  const latitude = Number(latitudeValue);
  const longitude = Number(longitudeValue);

  if (isValidCoordinatePair(latitude, longitude) && isInsideIndiaBounds(latitude, longitude)) {
    return { latitude, longitude };
  }

  if (isValidCoordinatePair(longitude, latitude) && isInsideIndiaBounds(longitude, latitude)) {
    return { latitude: longitude, longitude: latitude };
  }

  return null;
};

const parseCoordinateComponent = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;

  const coordinate = String(value).trim();
  const decimal = coordinate.match(/^[-+]?\d+(?:\.\d+)?$/);
  if (decimal) return Number(coordinate);

  // Supports 18°59'N, 18°59.5'N and 18°59'30"N.
  const dms = coordinate.match(
    /^(\d{1,3})°\s*(\d+(?:\.\d+)?)\s*['′]?\s*(?:(\d+(?:\.\d+)?)\s*["″]?)?\s*([NSEW])$/i
  );
  if (!dms) return null;

  const degrees = Number(dms[1]);
  const minutes = Number(dms[2]);
  const seconds = dms[3] ? Number(dms[3]) : 0;
  if (minutes >= 60 || seconds >= 60) return null;

  let result = degrees + (minutes / 60) + (seconds / 3600);
  if (['S', 'W'].includes(dms[4].toUpperCase())) result *= -1;
  return Number(result.toFixed(6));
};

const parseCoordinatePair = (value) => {
  if (typeof value !== 'string') return null;

  const parts = value.split(',').map(part => part.trim());
  if (parts.length !== 2) return null;

  const latitude = parseCoordinateComponent(parts[0]);
  const longitude = parseCoordinateComponent(parts[1]);

  return normalizeMapCoordinates(latitude, longitude);
};

const getCoordinateFromData = (currentData = {}) => {
  const latitude = currentData.LATITUDE ?? currentData.latitude ?? currentData.Latitude;
  const longitude = currentData.LONGITUDE ?? currentData.longitude ?? currentData.Longitude;

  if (latitude === undefined || longitude === undefined || latitude === '' || longitude === '') {
    return null;
  }

  const parsedLatitude = parseCoordinateComponent(latitude);
  const parsedLongitude = parseCoordinateComponent(longitude);

  return normalizeMapCoordinates(parsedLatitude, parsedLongitude);
};

const getTelemetryObject = (telemetryData) => {
  if (!telemetryData) return {};
  if (telemetryData instanceof Map) return Object.fromEntries(telemetryData);
  if (typeof telemetryData === 'object') return telemetryData;
  return {};
};

const getKnownTelemetryValue = (source = {}, keys = []) => {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null && source[key] !== '') {
      return source[key];
    }
  }

  return 'N/A';
};

const toMapCurrentData = (source = {}) => {
  const digitalOutput = getKnownTelemetryValue(source, [
    'Digital Output',
    'DIGITAL OUTPUT',
    'DigitalOutput',
    'DIGITAL_OUTPUT',
    'DIGITAL_OUT',
    'OUTPUT',
    'output',
    'DO1',
    'do1',
    'DO',
    'do'
  ]);
  const powerStatus = getKnownTelemetryValue(source, [
    'POWER STATUS',
    'POWER_STATUS',
    'POWER',
    'Power',
    'power'
  ]);

  return {
    DCV: getKnownTelemetryValue(source, ['DCV', 'dcv']),
    DCI: getKnownTelemetryValue(source, ['DCI', 'dci']),
    REF1: getKnownTelemetryValue(source, ['REF1', 'ref1']),
    LATITUDE: getKnownTelemetryValue(source, ['LATITUDE', 'latitude', 'Latitude']),
    LONGITUDE: getKnownTelemetryValue(source, ['LONGITUDE', 'longitude', 'Longitude']),
    'POWER STATUS': powerStatus,
    POWER_STATUS: powerStatus,
    POWER: powerStatus,
    'Digital Output': digitalOutput,
    'DIGITAL OUTPUT': digitalOutput,
    DO1: digitalOutput,
    DO: digitalOutput
  };
};

const getMapDeviceDto = async (device, latestTelemetry = null) => {
  const telemetryData = getTelemetryObject(latestTelemetry?.data);
  const currentData = toMapCurrentData(telemetryData);
  const telemetryLocation = latestTelemetry?.location || null;
  const configuredLocation = device.location || null;
  const telemetryLocationCoordinates = parseCoordinatePair(telemetryLocation);
  const telemetryCoordinates = getCoordinateFromData(currentData);
  const configuredLocationCoordinates = parseCoordinatePair(configuredLocation);
  const coordinates = telemetryLocationCoordinates
    || telemetryCoordinates
    || configuredLocationCoordinates;
  const rawLocation = telemetryLocation || configuredLocation || 'N/A';
  let locationName = rawLocation;

  if (coordinates) {
    locationName = await reverseGeocode(coordinates.latitude, coordinates.longitude)
      || rawLocation;
  }

  // Device.status is maintained by the status monitor. Telemetry.status
  // defaults to "online" and must not override an offline device.
  const status = device.status?.state || latestTelemetry?.status || 'offline';
  const lastSeen = device.status?.lastSeen || latestTelemetry?.timestamp || null;

  return {
    deviceId: device.deviceId,
    name: device.deviceName || device.deviceId,
    latitude: coordinates?.latitude ?? null,
    longitude: coordinates?.longitude ?? null,
    location: locationName,
    locationName,
    rawLocation,
    hasKnownLocation: Boolean(coordinates),
    status,
    isActive: status === 'online',
    lastSeen,
    currentData,
    ...currentData
  };
};

class DeviceController {
  // Get specific device by deviceId with historical data
  static async getDeviceById(req, res) {
    try {
      const { deviceId } = req.params;
      const Telemetry = require('../models/telemetry');

      // Find device in MongoDB
      const device = await Device.findOne({ deviceId }).lean();

      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      // Get last 24 hours of historical data
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const historicalData = await DeviceHistory.find({
        deviceId,
        timestamp: { $gte: oneDayAgo }
      })
      .sort({ timestamp: -1 })
      .limit(1000)
      .lean();

      // Fetch latest received telemetry to get reverse-geocoded location.
      // Device-reported TimeStamp can be older when a packet is replayed.
      let location = device.location || 'N/A';
      try {
        const latestTelemetry = await Telemetry.findOne({ deviceId })
          .select('location')
          .sort({ _id: -1 })
          .lean();
        
        if (latestTelemetry && latestTelemetry.location) {
          location = latestTelemetry.location;
        }
      } catch (err) {
        console.warn(`⚠️ Could not fetch telemetry location for ${deviceId}:`, err.message);
      }

      const coordMatch = typeof location === 'string'
        ? location.match(/^(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d*)$/)
        : null;
      if (coordMatch) {
        const resolvedLocation = await reverseGeocode(parseFloat(coordMatch[1]), parseFloat(coordMatch[2]));
        if (resolvedLocation) {
          location = resolvedLocation;
        }
      }

      // Transform device data
      const deviceData = {
        deviceId: device.deviceId,
        name: device.deviceName || device.deviceId,
        location: location,
        status: device.status?.state || 'offline',
        lastSeen: device.status?.lastSeen || null,
        currentData: device.sensors || {},
        mqttConfig: {
          brokerUrl: device.mqtt?.brokerUrl || null,
          topicPrefix: device.mqtt?.topicPrefix || null,
          topics: {
            data: device.mqtt?.topics?.data || `devices/${device.deviceId}/data`,
            status: device.mqtt?.topics?.status || `devices/${device.deviceId}/status`,
            control: device.mqtt?.topics?.control || `devices/${device.deviceId}/control`
          }
        },
        metadata: {
          icon: device.metadata?.icon || null,
          color: device.metadata?.color || null,
          description: device.metadata?.description || null,
          diNames: device.metadata?.diNames || null
        },
        configuration: device.configuration || null,
        historicalCollection: device.historicalCollection || null,
        createdAt: device.createdAt,
        updatedAt: device.updatedAt
      };

      res.json({
        success: true,
        device: deviceData,
        historicalData: {
          count: historicalData.length,
          timeRange: {
            from: oneDayAgo.toISOString(),
            to: new Date().toISOString()
          },
          data: historicalData
        }
      });
    } catch (error) {
      console.error('Error fetching device by ID:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Post sensor data for a specific device
  static async postDeviceData(req, res) {
    try {
      const { deviceId } = req.params;
      const sensorData = req.body;

      // Validate that we have some data
      if (!sensorData || Object.keys(sensorData).length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Bad request',
          message: 'Sensor data is required in request body'
        });
      }

      // Find or create device
      let device = await Device.findOne({ deviceId });

      if (!device) {
        // Create new device if it doesn't exist
        device = new Device({
          deviceId,
          deviceName: sensorData.name || deviceId,
          location: sensorData.location || 'N/A',
          sensors: {},
          status: {
            state: 'online',
            lastSeen: new Date()
          }
        });
      }

      // Update device's current sensor data
      device.sensors = {
        battery: sensorData.battery !== undefined ? sensorData.battery : device.sensors?.battery,
        signal: sensorData.signal !== undefined ? sensorData.signal : device.sensors?.signal,
        temperature: sensorData.temperature !== undefined ? sensorData.temperature : device.sensors?.temperature,
        humidity: sensorData.humidity !== undefined ? sensorData.humidity : device.sensors?.humidity,
        pressure: sensorData.pressure !== undefined ? sensorData.pressure : device.sensors?.pressure
      };

      // Update status to online and set lastSeen
      device.status = {
        state: 'online',
        lastSeen: new Date()
      };

      // Save device
      await device.save();

      // Store in historical data collection
      const historyEntry = await DeviceHistory.create({
        deviceId,
        timestamp: new Date(),
        data: sensorData,
        topic: sensorData.topic || `devices/${deviceId}/data`
      });

      // Emit real-time update via Socket.IO
      socketService.emitToAll('deviceUpdate', {
        type: 'device',
        topic: `devices/${deviceId}/data`,
        data: {
          id: deviceId,
          ...sensorData,
          timestamp: historyEntry.timestamp
        }
      });

      // Check alarms for this device data
      const event = sensorData.EVENT || sensorData.event || 'NORMAL';
      await alarmMonitoringService.checkAlarmsForDevice(sensorData, deviceId, event);

      res.json({
        success: true,
        message: 'Device data updated successfully',
        device: {
          deviceId: device.deviceId,
          currentData: device.sensors,
          status: device.status,
          lastSeen: device.status.lastSeen
        },
        historyId: historyEntry._id
      });
    } catch (error) {
      console.error('Error posting device data:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Get all devices from MongoDB
  static async getAllDevices(req, res) {
    try {
      const Telemetry = require('../models/telemetry');

      const devices = await Device.find({})
        .select('deviceId deviceName deviceType location status sensors metadata mqtt configuration')
        .lean();

      // Transform the data to match the expected frontend format
      const transformedDevices = await Promise.all(devices.map(async (device) => {
        let location = device.location || 'N/A';
        let currentData = {};

        // Fetch latest received telemetry data and extract only DCV, DCI, REF1
        try {
          const latestTelemetry = await Telemetry.findOne({ deviceId: device.deviceId })
            .select('data location timestamp status')
            .sort({ _id: -1 });
          
          if (latestTelemetry) {
            // Use telemetry location if available
            if (latestTelemetry.location) {
              location = latestTelemetry.location;
            }
            
            // Extract DCV, DCI, REF1, and Digital Output from telemetry data
            if (latestTelemetry.data) {
              let allData = {};
              if (latestTelemetry.data instanceof Map) {
                allData = Object.fromEntries(latestTelemetry.data);
              } else if (typeof latestTelemetry.data === 'object' && latestTelemetry.data !== null) {
                allData = latestTelemetry.data;
              }

              const getTelemetryValue = (...keys) => {
                for (const key of keys) {
                  if (allData[key] !== undefined && allData[key] !== null && allData[key] !== '') {
                    return allData[key];
                  }
                }
                return 'N/A';
              };

              const digitalOutput = getTelemetryValue(
                'Digital Output',
                'DIGITAL OUTPUT',
                'DigitalOutput',
                'DIGITAL_OUTPUT',
                'DIGITAL_OUT',
                'OUTPUT',
                'output',
                'DO1',
                'do1',
                'DO',
                'do'
              );
              
              // Extract only the required fields
              currentData = {
                DCV: getTelemetryValue('DCV', 'dcv'),
                DCI: getTelemetryValue('DCI', 'dci'),
                REF1: getTelemetryValue('REF1', 'ref1'),
                LATITUDE: getTelemetryValue('LATITUDE', 'latitude', 'Latitude'),
                LONGITUDE: getTelemetryValue('LONGITUDE', 'longitude', 'Longitude'),
                'Digital Output': digitalOutput,
                'DIGITAL OUTPUT': digitalOutput,
                DO1: digitalOutput,
                DO: digitalOutput
              };
              
              console.log(`📊 Device ${device.deviceId} extracted sensor values:`, currentData);
            }
          }
        } catch (err) {
          console.warn(`⚠️ Could not fetch telemetry for ${device.deviceId}:`, err.message);
        }

        const locationCoordinates = parseCoordinatePair(location);
        const telemetryCoordinates = getCoordinateFromData(currentData);
        const coordinates = locationCoordinates || telemetryCoordinates;
        const rawLocation = location;
        let locationName = location;

        // Reverse geocode only for display; keep raw coordinates for map placement.
        if (locationCoordinates) {
          locationName = await reverseGeocode(locationCoordinates.latitude, locationCoordinates.longitude);
        }

        return {
          id: device._id ? device._id.toString() : device.deviceId,
          deviceId: device.deviceId,
          name: device.deviceName || device.deviceId,
          deviceName: device.deviceName || device.deviceId,
          deviceType: device.deviceType || 'IoT Sensor',
          type: device.deviceType || 'IoT Sensor',
          location: locationName,
          locationName: locationName,
          rawLocation: rawLocation,
          latitude: coordinates?.latitude ?? null,
          longitude: coordinates?.longitude ?? null,
          status: device.status?.state || 'offline',
          lastSeen: device.status?.lastSeen || null,
          currentData: currentData,
          mqttTopic: device.mqtt?.topics?.data || `devices/${device.deviceId}/data`,
          icon: device.metadata?.icon || null,
          color: device.metadata?.color || null,
          description: device.metadata?.description || null,
          diNames: device.metadata?.diNames || null,
          metadata: {
            icon: device.metadata?.icon || null,
            color: device.metadata?.color || null,
            description: device.metadata?.description || null,
            diNames: device.metadata?.diNames || null
          },
          configuration: device.configuration || null
        };
      }));

      res.json({
        success: true,
        count: transformedDevices.length,
        devices: transformedDevices
      });
    } catch (error) {
      console.error('Error fetching devices from MongoDB:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Get device locations in the exact shape consumed by the dashboard map.
  static async getDeviceMapLocations(req, res) {
    try {
      const Telemetry = require('../models/telemetry');

      const devices = await Device.find({})
        .select('deviceId deviceName location status')
        .lean();

      const mapDevices = await Promise.all(devices.map(async (device) => {
        let latestTelemetry = null;

        try {
          latestTelemetry = await Telemetry.findOne({ deviceId: device.deviceId })
            .select('data location timestamp status')
            .sort({ _id: -1 })
            .lean();
        } catch (err) {
          console.warn(`⚠️ Could not fetch map telemetry for ${device.deviceId}:`, err.message);
        }

        return getMapDeviceDto(device, latestTelemetry);
      }));

      res.json({
        success: true,
        count: mapDevices.length,
        devices: mapDevices
      });
    } catch (error) {
      console.error('Error fetching device map locations:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Update editable device details
  static async updateDevice(req, res) {
    try {
      const { deviceId } = req.params;
      const {
        deviceId: nextDeviceId,
        deviceName,
        location,
        deviceType,
        icon,
        color,
        description,
        mqttBroker,
        mqttUsername,
        mqttPassword,
        topicPrefix,
        dataTopic,
        statusTopic,
        commandTopic
      } = req.body;

      const trimmedDeviceId = String(nextDeviceId || '').trim();
      const trimmedDeviceName = String(deviceName || '').trim();

      if (!trimmedDeviceId || !trimmedDeviceName) {
        return res.status(400).json({
          success: false,
          error: 'deviceId and deviceName are required'
        });
      }

      let device = await Device.findOne({ deviceId });

      if (!device && /^[0-9a-fA-F]{24}$/.test(deviceId)) {
        device = await Device.findById(deviceId);
      }

      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      if (trimmedDeviceId !== device.deviceId) {
        const duplicateDevice = await Device.findOne({ deviceId: trimmedDeviceId });
        if (duplicateDevice && String(duplicateDevice._id) !== String(device._id)) {
          return res.status(409).json({
            success: false,
            error: `Device with ID ${trimmedDeviceId} already exists`
          });
        }
      }

      const previousDeviceId = device.deviceId;

      device.deviceId = trimmedDeviceId;
      device.deviceName = trimmedDeviceName;
      device.location = location || 'Unknown Location';
      device.deviceType = deviceType || 'IoT Sensor';
      device.mqtt = {
        brokerUrl: mqttBroker || device.mqtt?.brokerUrl || process.env.MQTT_BROKER_URL,
        topicPrefix: topicPrefix || `devices/${trimmedDeviceId}`,
        topics: {
          data: dataTopic || `devices/${trimmedDeviceId}/data`,
          status: statusTopic || `devices/${trimmedDeviceId}/status`,
          control: commandTopic || `devices/${trimmedDeviceId}/commands`
        },
        credentials: {
          username: mqttUsername || device.mqtt?.credentials?.username || process.env.MQTT_USERNAME,
          password: mqttPassword || device.mqtt?.credentials?.password || process.env.MQTT_PASSWORD
        }
      };
      device.metadata = {
        ...(device.metadata?.toObject ? device.metadata.toObject() : device.metadata || {}),
        icon: icon || device.metadata?.icon || 'bi-device',
        color: color || device.metadata?.color || '#6c757d',
        description: description !== undefined ? description : (device.metadata?.description || '')
      };

      await device.save();

      if (previousDeviceId !== trimmedDeviceId) {
        const Telemetry = require('../models/telemetry');
        await Promise.all([
          DeviceHistory.updateMany({ deviceId: previousDeviceId }, { $set: { deviceId: trimmedDeviceId } }),
          Telemetry.updateMany({ deviceId: previousDeviceId }, { $set: { deviceId: trimmedDeviceId } })
        ]);
      }

      res.json({
        success: true,
        message: 'Device updated successfully',
        device: {
          id: device._id.toString(),
          originalDeviceId: deviceId,
          deviceId: device.deviceId,
          name: device.deviceName,
          deviceName: device.deviceName,
          deviceType: device.deviceType,
          type: device.deviceType,
          location: device.location,
          status: device.status?.state || 'offline',
          lastSeen: device.status?.lastSeen || null,
          icon: device.metadata?.icon || 'bi-device',
          color: device.metadata?.color || '#6c757d',
          description: device.metadata?.description || ''
        }
      });
    } catch (error) {
      console.error('Error updating device:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to update device',
        message: error.message
      });
    }
  }

  // Update custom Digital Input display names for a device
  static async updateDeviceDiNames(req, res) {
    try {
      const { deviceId } = req.params;
      const inputNames = req.body?.diNames || {};
      const allowedKeys = ['DI1', 'DI2', 'DI3', 'DI4'];
      const updates = {};

      for (const key of allowedKeys) {
        const rawValue = inputNames[key];
        if (typeof rawValue !== 'string') {
          return res.status(400).json({
            success: false,
            error: 'Invalid Digital Input name',
            message: `${key} must be a non-empty string`
          });
        }

        const trimmedValue = rawValue.trim();
        if (!trimmedValue) {
          return res.status(400).json({
            success: false,
            error: 'Invalid Digital Input name',
            message: `${key} cannot be empty`
          });
        }

        updates[`metadata.diNames.${key}`] = trimmedValue.slice(0, 60);
      }

      const device = await Device.findOneAndUpdate(
        { deviceId },
        { $set: updates },
        { new: true, runValidators: true }
      ).select('deviceId deviceName metadata').lean();

      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      res.json({
        success: true,
        message: 'Digital Input names updated successfully',
        deviceId: device.deviceId,
        diNames: device.metadata?.diNames || null
      });
    } catch (error) {
      console.error('Error updating Digital Input names:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Delete a device by deviceId or MongoDB _id
  static async deleteDevice(req, res) {
    try {
      const { deviceId } = req.params;

      // Try to find device by deviceId first, then by MongoDB _id
      let device = await Device.findOne({ deviceId });
      
      // If not found by deviceId, try by MongoDB _id
      if (!device) {
        device = await Device.findById(deviceId);
      }
      
      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      // Remove device from database using the document's _id
      await Device.deleteOne({ _id: device._id });

      // Also remove any historical data for this device
      const DeviceHistory = require('../models/DeviceHistory');
      await DeviceHistory.deleteMany({ deviceId: device.deviceId });

      console.log(`🗑️  Device deleted: ${device.deviceName || device.deviceId} (ID: ${device.deviceId})`);

      res.json({
        success: true,
        message: 'Device deleted successfully',
        deviceId: device.deviceId,
        deviceName: device.deviceName || device.deviceId
      });
    } catch (error) {
      console.error('Error deleting device:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Get all devices data (legacy MQTT-based endpoint)
  static async getDevices(req, res) {
    try {
      const deviceData = mqttService.getDeviceData();
      const connectionStatus = mqttService.getConnectionStatus();
      const lastUpdate = mqttService.getLastTimestamp();

      res.json({
        success: true,
        data: { 
          device: deviceData.device,
          connectionStatus: connectionStatus.device,
          lastUpdate
        }
      });
    } catch (error) {
      console.error('Error getting devices:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error'
      });
    }
  }

  // Send message to device
  static async sendMessage(req, res) {
    try {
      const { text, type = 'individual' } = req.body;
      
      if (!text || !text.trim()) {
        return res.status(400).json({
          success: false,
          error: 'Message text is required'
        });
      }

      if (!mqttService.isDeviceConnected()) {
        return res.status(503).json({
          success: false,
          error: 'Device 123 is not connected'
        });
      }

      const messagePayload = {
        message: text.trim(),
        timestamp: new Date().toISOString(),
        sender: req.user ? req.user.username : 'api',
        senderId: req.user ? req.user.userId : 'anonymous',
        type: type
      };

      mqttService.publishMessage(messagePayload, (err) => {
        if (err) {
          console.error('❌ API: Error publishing to device 123:', err);
          res.status(500).json({
            success: false,
            error: `Failed to send message: ${err.message}`
          });
        } else {
          console.log('✅ API: Message published to device 123 successfully');
          res.json({
            success: true,
            messageId: `msg_${Date.now()}`,
            details: `Message sent to device 123 via API`
          });
          
          // Notify all connected Socket.io clients about the message
          socketService.emitToAll('messageNotification', {
            type: 'sent',
            message: messagePayload,
            targets: 'device-123',
            sender: messagePayload.sender
          });
        }
      });
    } catch (error) {
      console.error('Error sending message:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error'
      });
    }
  }

  // Set device to Interrupt mode
  static async setInterruptMode(req, res) {
    try {
      const { deviceId } = req.params;
      const config = req.body;

      if (!mqttService.isDeviceConnected()) {
        return res.status(503).json({
          success: false,
          error: `Device ${deviceId} is not connected`
        });
      }

      const result = await mqttService.setInterruptMode(deviceId, config);

      res.json({
        success: true,
        message: 'Interrupt mode configuration sent with acknowledgment tracking',
        commandId: result.commandId,
        data: result
      });

      // Notify clients about the configuration change
      socketService.emitToAll('deviceConfigurationSent', {
        deviceId,
        configType: 'Interrupt',
        commandId: result.commandId,
        timestamp: new Date().toISOString()
      });

    } catch (error) {
      console.error('Error setting interrupt mode:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  }

  // Set device to Manual mode
  static async setManualMode(req, res) {
    try {
      const { deviceId } = req.params;
      const { action } = req.body;

      if (!action) {
        return res.status(400).json({
          success: false,
          error: 'Action is required for manual mode'
        });
      }

      if (!mqttService.isDeviceConnected()) {
        return res.status(503).json({
          success: false,
          error: `Device ${deviceId} is not connected`
        });
      }

      const result = await mqttService.setManualMode(deviceId, action);

      res.json({
        success: true,
        message: 'Manual mode configuration sent with acknowledgment tracking',
        commandId: result.commandId,
        data: result
      });

      // Notify clients about the configuration change
      socketService.emitToAll('deviceConfigurationSent', {
        deviceId,
        configType: 'Manual',
        commandId: result.commandId,
        action,
        timestamp: new Date().toISOString()
      });

    } catch (error) {
      console.error('Error setting manual mode:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  }

  // Set device to Normal mode
  static async setNormalMode(req, res) {
    try {
      const { deviceId } = req.params;
      const config = req.body;

      if (!mqttService.isDeviceConnected()) {
        return res.status(503).json({
          success: false,
          error: `Device ${deviceId} is not connected`
        });
      }

      const result = await mqttService.setNormalMode(deviceId, config);

      res.json({
        success: true,
        message: 'Normal mode configuration sent with acknowledgment tracking',
        commandId: result.commandId,
        data: result
      });

      // Notify clients about the configuration change
      socketService.emitToAll('deviceConfigurationSent', {
        deviceId,
        configType: 'Normal',
        commandId: result.commandId,
        timestamp: new Date().toISOString()
      });

    } catch (error) {
      console.error('Error setting normal mode:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  }

  // Set device to DPOL mode
  static async setDpolMode(req, res) {
    try {
      const { deviceId } = req.params;
      const config = req.body;

      if (!mqttService.isDeviceConnected()) {
        return res.status(503).json({
          success: false,
          error: `Device ${deviceId} is not connected`
        });
      }

      const result = await mqttService.setDpolMode(deviceId, config);

      res.json({
        success: true,
        message: 'DPOL mode configuration sent with acknowledgment tracking',
        commandId: result.commandId,
        data: result
      });

      // Notify clients about the configuration change
      socketService.emitToAll('deviceConfigurationSent', {
        deviceId,
        configType: 'DPOL',
        commandId: result.commandId,
        timestamp: new Date().toISOString()
      });

    } catch (error) {
      console.error('Error setting DPOL mode:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  }

  // Set device to INST mode
  static async setInstMode(req, res) {
    try {
      const { deviceId } = req.params;
      const config = req.body;

      if (!mqttService.isDeviceConnected()) {
        return res.status(503).json({
          success: false,
          error: `Device ${deviceId} is not connected`
        });
      }

      const result = await mqttService.setInstMode(deviceId, config);

      res.json({
        success: true,
        message: 'INST mode configuration sent with acknowledgment tracking',
        commandId: result.commandId,
        data: result
      });

      // Notify clients about the configuration change
      socketService.emitToAll('deviceConfigurationSent', {
        deviceId,
        configType: 'INST',
        commandId: result.commandId,
        timestamp: new Date().toISOString()
      });

    } catch (error) {
      console.error('Error setting INST mode:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  }

  // Set device settings configuration
  static async setSettingsMode(req, res) {
    try {
      const { deviceId } = req.params;
      const config = req.body;

      if (!mqttService.isDeviceConnected()) {
        return res.status(503).json({
          success: false,
          error: `Device ${deviceId} is not connected`
        });
      }

      const result = await mqttService.setSettingsConfiguration(deviceId, config);

      res.json({
        success: true,
        message: 'Settings configuration sent with acknowledgment tracking',
        commandId: result.commandId,
        data: result
      });

      // Notify clients about the configuration change
      socketService.emitToAll('deviceConfigurationSent', {
        deviceId,
        configType: 'settings',
        commandId: result.commandId,
        timestamp: new Date().toISOString()
      });

    } catch (error) {
      console.error('Error setting device settings:', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  }

  // Create a new device
  static async createDevice(req, res) {
    try {
      const { 
        deviceId, 
        deviceName, 
        location, 
        deviceType,
        icon, 
        color, 
        description,
        mqttBroker,
        mqttUsername,
        mqttPassword,
        topicPrefix,
        dataTopic,
        statusTopic,
        commandTopic
      } = req.body;
      
      // Validate required fields
      if (!deviceId || !deviceName) {
        return res.status(400).json({ 
          success: false,
          error: 'deviceId and deviceName are required' 
        });
      }
      
      // Check if device already exists
      const existingDevice = await Device.findOne({ deviceId });
      if (existingDevice) {
        return res.status(409).json({ 
          success: false,
          error: `Device with ID ${deviceId} already exists` 
        });
      }
      
      // Create new device
      const newDevice = await Device.create({
        deviceId,
        deviceName,
        location: location || 'Unknown Location',
        deviceType: deviceType || 'IoT Sensor',
        mqtt: {
          brokerUrl: mqttBroker || process.env.MQTT_BROKER_URL,
          topicPrefix: topicPrefix || `devices/${deviceId}`,
          topics: {
            data: dataTopic || `devices/${deviceId}/data`,
            status: statusTopic || `devices/${deviceId}/status`,
            control: commandTopic || `devices/${deviceId}/commands`
          },
          credentials: {
            username: mqttUsername || process.env.MQTT_USERNAME,
            password: mqttPassword || process.env.MQTT_PASSWORD
          }
        },
        sensors: {
          battery: 0,
          signal: 0,
          temperature: 0
        },
        status: {
          state: 'offline',
          lastSeen: null
        },
        metadata: {
          icon: icon || 'bi-device',
          color: color || '#6c757d',
          description: description || '',
          deviceType: deviceType || 'IoT Sensor'
        }
      });
      
      console.log('✅ Created new device:', {
        deviceId: newDevice.deviceId,
        name: newDevice.deviceName,
        mqttBroker: newDevice.mqtt.brokerUrl,
        topics: newDevice.mqtt.topics
      });
      
      res.status(201).json({
        success: true,
        message: 'Device created successfully',
        device: {
          deviceId: newDevice.deviceId,
          name: newDevice.deviceName,
          deviceName: newDevice.deviceName,
          deviceType: newDevice.deviceType,
          type: newDevice.deviceType,
          location: newDevice.location,
          status: newDevice.status.state,
          route: `/devices/${newDevice.deviceId}`,
          mqtt: {
            brokerUrl: newDevice.mqtt.brokerUrl,
            topics: newDevice.mqtt.topics
          }
        }
      });
    } catch (error) {
      console.error('❌ Error creating device:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create device',
        message: error.message
      });
    }
  }

  // Health check endpoint
  static async getHealth(req, res) {
    try {
      const deviceData = mqttService.getDeviceData();
      const connectionStatus = mqttService.getConnectionStatus();

      res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        device: deviceData.device ? 'connected' : 'no-data',
        connectionStatus: connectionStatus.device,
        user: req.user ? req.user.username : 'anonymous'
      });
    } catch (error) {
      console.error('Error getting health:', error);
      res.status(500).json({
        status: 'error',
        error: 'Internal server error'
      });
    }
  }

  // Get device settings/configuration
  static async getDeviceSettings(req, res) {
    try {
      const { deviceId } = req.params;

      const device = await Device.findOne({ deviceId })
        .select('deviceId deviceName configuration')
        .lean();

      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      res.json({
        success: true,
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        configuration: device.configuration || {
          deviceSettings: {},
          lastUpdated: null,
          updatedBy: null
        }
      });
    } catch (error) {
      console.error('Error fetching device settings:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Set logging interval for device
  static async setLoggingInterval(req, res) {
    try {
      const { deviceId } = req.params;
      const { commandType, parameters } = req.body;

      // Validate input
      if (!parameters || typeof parameters.interval !== 'number') {
        return res.status(400).json({
          success: false,
          error: 'Bad request',
          message: 'Logging interval (in seconds) is required'
        });
      }

      // Find device
      const device = await Device.findOne({ deviceId });
      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      console.log(`📤 [MQTT] Setting logging interval via complete settings frame for device ${deviceId}`);
      
      // Ensure both logging_interval and logging_interval_format are set
      let loggingInterval = parameters.logging_interval || parameters.interval;
      let loggingIntervalFormat = parameters.logging_interval_format;
      
      // If only numeric interval is provided, convert to hh:mm:ss
      if (typeof loggingInterval === 'number' && !loggingIntervalFormat) {
        loggingIntervalFormat = secondsToHHMMSS(loggingInterval);
        console.log(`🔄 Converted logging_interval ${loggingInterval}s to ${loggingIntervalFormat}`);
      }
      
      // If only hh:mm:ss format is provided, convert to seconds
      if (typeof loggingIntervalFormat === 'string' && typeof loggingInterval !== 'number') {
        loggingInterval = hhmmssToSeconds(loggingIntervalFormat);
        console.log(`🔄 Converted logging_interval_format ${loggingIntervalFormat} to ${loggingInterval}s`);
      }
      
      // Use the proper MQTT service method to send complete settings frame
      try {
        // Use logging_interval_format (hh:mm:ss) for the configuration
        const config = {
          loggingInterval: {
            value: loggingIntervalFormat || "00:30:00",
            enabled: true
          }
        };
        
        // This will send the complete settings frame with logging_interval and logging_interval_format
        // Use deviceId (string like "123"), not device._id (MongoDB ObjectId) to match memory cache keys
        const result = await mqttService.setLoggingConfiguration(deviceId, config);
        console.log(`✅ [MQTT] Complete settings frame sent successfully to ${deviceId}`);
        
        // Update device configuration in database
        const updateData = {
          $set: {
            'configuration.deviceSettings.logging_interval': loggingInterval,
            'configuration.deviceSettings.logging_interval_format': loggingIntervalFormat,
            'configuration.deviceSettings.loggingInterval': loggingIntervalFormat,
            'configuration.lastUpdated': new Date(),
            'configuration.updatedBy': req.user ? req.user.username : 'system'
          }
        };

        await Device.updateOne({ deviceId }, updateData);
        console.log(`💾 Saved logging interval to database: logging_interval=${loggingInterval}s, logging_interval_format="${loggingIntervalFormat}"`);

        res.json({
          success: true,
          message: 'Logging interval updated successfully - complete settings frame sent',
          data: {
            deviceId,
            logging_interval: loggingInterval,
            logging_interval_format: loggingIntervalFormat,
            description: parameters.description,
            storedInDatabase: true,
            completeSettingsFrameSent: true,
            timestamp: new Date().toISOString()
          }
        });

      } catch (mqttError) {
        console.error(`❌ [MQTT] Failed to send complete settings frame:`, mqttError);
        
        // Still try to update database even if MQTT fails
        const updateData = {
          $set: {
            'configuration.deviceSettings.logging_interval': loggingInterval,
            'configuration.deviceSettings.logging_interval_format': loggingIntervalFormat,
            'configuration.deviceSettings.loggingInterval': loggingIntervalFormat,
            'configuration.lastUpdated': new Date(),
            'configuration.updatedBy': req.user ? req.user.username : 'system'
          }
        };

        await Device.updateOne({ deviceId }, updateData);
        console.log(`💾 Saved logging interval to database (fallback): logging_interval=${loggingInterval}s, logging_interval_format="${loggingIntervalFormat}"`);

        res.status(500).json({
          success: false,
          error: 'MQTT communication failed',
          message: 'Settings saved to database but could not send to device',
          data: {
            deviceId,
            storedInDatabase: true,
            completeSettingsFrameSent: false
          }
        });
      }

    } catch (error) {
      console.error('Error setting logging interval:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Get device settings/configuration
  static async getDeviceSettings(req, res) {
    try {
      const { deviceId } = req.params;
      console.log(`📖 Getting settings for device ${deviceId}`);

      // Get device settings from MQTT service memory
      const settings = mqttService.getDeviceSettings(deviceId);

      if (!settings) {
        console.log(`❌ No settings found for device ${deviceId}`);
        return res.json({
          success: true,
          data: {
            deviceId,
            parameters: {},
            message: 'No settings configured for this device'
          }
        });
      }

      console.log(`✅ Found settings for device ${deviceId}:`, {
        'Shunt Voltage': settings['Shunt Voltage'],
        'Shunt Current': settings['Shunt Current'],
        totalParams: Object.keys(settings).length
      });

      res.json({
        success: true,
        data: {
          deviceId,
          parameters: settings,
          lastUpdated: new Date().toISOString()
        }
      });

    } catch (error) {
      console.error('Error getting device settings:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Get event mappings for frontend use
  static async getEventMappings(req, res) {
    try {
      const eventMappings = mqttService.getEventMappings();
      
      res.json({
        success: true,
        data: {
          eventMappings: eventMappings,
          description: 'Event/Mode code to name mappings',
          usage: 'Use these mappings to display readable event names in the frontend'
        }
      });

    } catch (error) {
      console.error('Error getting event mappings:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  // Get device parameters by device name for alarm creation
  static async getDeviceParametersByName(req, res) {
    try {
      const { deviceName } = req.params;

      // Find device by name
      const device = await Device.findOne({ 
        $or: [
          { deviceName: deviceName },
          { deviceId: deviceName }
        ] 
      }).lean();

      if (!device) {
        return res.status(404).json({
          success: false,
          message: 'Device not found',
          data: null
        });
      }

      // Extract device parameters
      const deviceParams = {
        deviceId: device.deviceId,
        deviceName: device.deviceName || device.deviceId,
        location: device.location || 'N/A',
        status: device.status?.state || 'offline',
        device_params: {
          ref_1: device.configuration?.deviceSettings?.referenceFail || 0,
          ref_2: device.configuration?.deviceSettings?.referenceUP || 0,
          ref_3: device.configuration?.deviceSettings?.referenceOP || 0,
          dcv: device.sensors?.voltage || 0, // DC Voltage from sensors
          dci: device.sensors?.current || 0, // DC Current from sensors
          acv: device.sensors?.acVoltage || 0  // AC Voltage from sensors
        },
        sensors: device.sensors || {},
        configuration: device.configuration?.deviceSettings || {}
      };

      res.json({
        success: true,
        data: deviceParams
      });
    } catch (error) {
      console.error('Error fetching device parameters:', error);
      res.status(500).json({
        success: false,
        message: 'Error fetching device parameters',
        error: error.message
      });
    }
  }

  /**
   * Send complete settings payload with all fields
   * Used by the caching system to send all accumulated changes at once
   */
  static async sendCompleteSettingsPayload(req, res) {
    try {
      const { deviceId } = req.params;
      let completePayload = req.body;

      console.log(`📤 [SETTINGS CACHE] Received payload for device ${deviceId}:`, JSON.stringify(completePayload, null, 2).substring(0, 500));

      // CRITICAL FIX: If payload has nested Parameters, extract it
      // Frontend sends just the parameters object, but ensure we're not double-wrapping
      if (completePayload.Parameters && !completePayload.Electrode) {
        // Payload is wrapped - extract Parameters
        console.log(`🔄 Extracting Parameters from wrapped payload`);
        completePayload = completePayload.Parameters;
      }

      // Validate that we have a payload with actual settings
      if (!completePayload || typeof completePayload !== 'object') {
        return res.status(400).json({
          success: false,
          error: 'Bad request',
          message: 'Complete settings payload is required in request body'
        });
      }

      if (completePayload['Ref U/P'] !== undefined && completePayload['Reference UP'] === undefined) {
        completePayload['Reference UP'] = completePayload['Ref U/P'];
      }

      if (completePayload['Ref U/P'] !== undefined) {
        delete completePayload['Ref U/P'];
      }

      // Check if device exists
      const device = await Device.findOne({ deviceId });
      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      // Normalize the payload to ensure raw numeric values (no pre-formatting)
      // The MQTT service will handle all formatting when sending
      const normalizedPayload = {};
      
      // Map of fields and their expected raw format
      const fieldMappings = {
        'Electrode': (v) => typeof v === 'number' ? v : parseInt(v),
        'Event': (v) => typeof v === 'number' ? v : parseInt(v),
        'Manual Mode Action': (v) => typeof v === 'number' ? v : parseInt(v),
        'Instant Mode': (v) => typeof v === 'number' ? v : parseInt(v),
        'Shunt Voltage': (v) => typeof v === 'number' ? v : parseFloat(v),
        'Shunt Current': (v) => typeof v === 'number' ? v : parseFloat(v),
        'Reference Fail': (v) => typeof v === 'number' ? v : parseFloat(v),
        'Reference UP': (v) => typeof v === 'number' ? v : parseFloat(v),
        'Reference OP': (v) => typeof v === 'number' ? v : parseFloat(v),
        'Interrupt ON Time': (v) => typeof v === 'number' ? v : parseInt(v),
        'Interrupt OFF Time': (v) => typeof v === 'number' ? v : parseInt(v),
        'Interrupt Start TimeStamp': (v) => v,
        'Interrupt Stop TimeStamp': (v) => v,
        'Depolarization Start TimeStamp': (v) => v,
        'Depolarization Stop TimeStamp': (v) => v,
        'Depolarization_interval': (v) => v,
        'Instant Start TimeStamp': (v) => v,
        'Instant End TimeStamp': (v) => v,
        'logging_interval': (v) => {
          // Convert HH:MM:SS to seconds if needed
          if (typeof v === 'string' && v.includes(':')) {
            const parts = v.split(':');
            return parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseInt(parts[2]);
          }
          return typeof v === 'number' ? v : parseInt(v);
        }
      };

      // Normalize each field
      for (const [key, value] of Object.entries(completePayload)) {
        if (fieldMappings[key] && value !== undefined && value !== null) {
          try {
            normalizedPayload[key] = fieldMappings[key](value);
          } catch (e) {
            console.warn(`⚠️ Could not normalize ${key}: ${value}, keeping as-is`);
            normalizedPayload[key] = value;
          }
        } else {
          // Keep fields that aren't in mapping (pass-through)
          normalizedPayload[key] = value;
        }
      }

      console.log(`✅ Normalized payload:`, JSON.stringify(normalizedPayload, null, 2).substring(0, 500));

      // Check MQTT connection
      if (!mqttService.isDeviceConnected()) {
        console.warn(`⚠️ Device ${deviceId} not connected, but saving to database`);
      }

      // CRITICAL: Update MQTT service cache with the normalized payload before sending
      // This ensures sendCompleteSettingsPayload() uses the latest settings, not stale cache
      console.log(`🔄 Updating MQTT cache with normalized payload for device ${deviceId}`);
      const cacheUpdate = await mqttService.updateDeviceSettingsCache(deviceId, normalizedPayload);
      if (!cacheUpdate.success) {
        console.warn(`⚠️ Could not update MQTT cache: ${cacheUpdate.error}`);
      }

      // Send complete settings payload via MQTT service
      try {
        const result = await mqttService.sendCompleteSettingsPayload(deviceId);
        console.log(`✅ Complete settings payload sent via MQTT to ${deviceId}`);
      } catch (mqttError) {
        console.warn(`⚠️ MQTT send failed: ${mqttError.message}. Will still save to database.`);
      }

      // Store the normalized settings in database
      const updateData = {
        $set: {
          'configuration.deviceSettings': normalizedPayload,
          'configuration.lastUpdated': new Date(),
          'configuration.updatedBy': req.user ? req.user.username : 'system',
          'configuration.updateMethod': 'complete-payload'
        }
      };

      await Device.updateOne({ deviceId }, updateData);
      console.log(`💾 Saved normalized settings payload to database for device ${deviceId}`);

      res.json({
        success: true,
        message: 'Complete settings payload sent and saved',
        data: {
          deviceId,
          settingsCount: Object.keys(completePayload).length,
          settings: completePayload,
          saved: true,
          timestamp: new Date().toISOString()
        }
      });

    } catch (error) {
      console.error('Error sending complete settings payload:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }

  /**
   * Batch update multiple settings and send as complete payload
   * Used by the caching system for batch updates
   */
  static async batchUpdateSettings(req, res) {
    try {
      const { deviceId } = req.params;
      const { updates } = req.body;

      console.log(`📤 [SETTINGS CACHE] Batch updating settings for device ${deviceId}:`, updates);

      // Validate input
      if (!updates || typeof updates !== 'object' || Object.keys(updates).length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Bad request',
          message: 'updates object with settings is required in request body'
        });
      }

      // Check if device exists
      const device = await Device.findOne({ deviceId });
      if (!device) {
        return res.status(404).json({
          success: false,
          error: 'Device not found',
          message: `Device with ID ${deviceId} does not exist`
        });
      }

      // Get current settings from database to merge with updates
      const currentSettings = device.configuration?.deviceSettings || {};
      
      // Merge updates with current settings to create complete payload
      const completePayload = {
        ...currentSettings,
        ...updates
      };

      console.log(`📦 [SETTINGS CACHE] Complete merged payload:`, completePayload);

      // Check MQTT connection
      if (!mqttService.isDeviceConnected()) {
        console.warn(`⚠️ Device ${deviceId} not connected, but saving to database`);
      }

      // CRITICAL: Update MQTT service cache with the merged payload before sending
      console.log(`🔄 Updating MQTT cache with merged payload for device ${deviceId}`);
      const cacheUpdate = await mqttService.updateDeviceSettingsCache(deviceId, completePayload);
      if (!cacheUpdate.success) {
        console.warn(`⚠️ Could not update MQTT cache: ${cacheUpdate.error}`);
      }

      // Send complete payload via MQTT service
      try {
        const result = await mqttService.sendCompleteSettingsPayload(deviceId);
        console.log(`✅ Batch settings sent via MQTT to ${deviceId}`);
      } catch (mqttError) {
        console.warn(`⚠️ MQTT send failed: ${mqttError.message}. Will still save to database.`);
      }

      // Store in database
      const updateData = {
        $set: {
          'configuration.deviceSettings': completePayload,
          'configuration.lastUpdated': new Date(),
          'configuration.updatedBy': req.user ? req.user.username : 'system',
          'configuration.updateMethod': 'batch-update'
        }
      };

      await Device.updateOne({ deviceId }, updateData);
      console.log(`💾 Saved batch updated settings to database for device ${deviceId}`);

      res.json({
        success: true,
        message: 'Batch settings updated and sent successfully',
        data: {
          deviceId,
          updateCount: Object.keys(updates).length,
          updates,
          completePayload,
          saved: true,
          timestamp: new Date().toISOString()
        }
      });

    } catch (error) {
      console.error('Error batch updating settings:', error);
      res.status(500).json({
        success: false,
        error: 'Internal server error',
        message: error.message
      });
    }
  }
}

module.exports = DeviceController;
